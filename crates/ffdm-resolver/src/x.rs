//! Public X posts and their attached articles, in an anonymous browser profile.
mod article;
use crate::{
    browser::HeadlessPage,
    browser_metadata::{response_text, MetadataTraffic, MAX_BODY_BYTES},
    generic::{GenericCandidate, GenericResource},
};
use anyhow::{bail, ensure, Context, Result};
use reqwest::Url;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, time::Duration};

#[derive(Debug, PartialEq)]
struct Post<'a> {
    id: &'a str,
    index: Option<usize>,
}

fn post(url: &Url) -> Result<Post<'_>> {
    ensure!(
        crate::routing::platform(url.as_str()) == Some("X") && url.port().is_none(),
        "请使用 X / Twitter 的单条帖子链接"
    );
    let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
    let (id, tail) = match parts.as_slice() {
        [_, "status", id, tail @ ..] | ["i", "web", "status", id, tail @ ..] => (*id, tail),
        _ => bail!("X 帖子链接无效"),
    };
    ensure!(
        id.len() <= 20 && id.parse::<u64>().is_ok_and(|n| n > 0),
        "X 帖子编号无效"
    );
    let index = match tail {
        [] => None,
        ["video", n] => Some(
            n.parse::<usize>()
                .ok()
                .filter(|n| *n > 0)
                .context("X 视频序号无效")?,
        ),
        ["photo", _] => bail!("这是 X 图片链接，请使用视频链接或帖子原链接"),
        _ => bail!("X 视频链接无效"),
    };
    Ok(Post { id, index })
}

pub(crate) enum Resource {
    Post(GenericResource),
    Article(article::Article),
}

pub(crate) async fn resolve(input: &Url, legacy: &ytdown::Ytdown) -> Result<Resource> {
    if input.path().starts_with("/i/article/") {
        bail!("请打开这篇 X 文章，复制发布文章的帖子链接（包含 /status/），无需查找单独的视频链接");
    }
    let target = post(input)?;
    // ytdown selects the first video regardless of the URL suffix. Only
    // unindexed posts can safely use that fast path.
    if target.index.is_none() {
        if let Ok(Ok(ytdown::MediaInfo::Single(info))) =
            tokio::time::timeout(Duration::from_secs(5), legacy.resolve(input.as_str())).await
        {
            if !info.is_live && info.id == target.id {
                let candidates = variants(info.formats.iter().map(|f| (f.url.as_str(), f.bitrate)));
                if !candidates.is_empty() {
                    return Ok(Resource::Post(GenericResource {
                        id: info.id,
                        title: title(&info.title, info.uploader_id.as_deref(), &target),
                        duration_seconds: info.duration.map(|duration| duration.as_secs()),
                        candidates,
                        embed: None,
                    }));
                }
            }
        }
    }
    let mut browser = tokio::time::timeout(Duration::from_secs(7), HeadlessPage::launch())
        .await
        .context("X 公开播放器启动超时")??;
    let result = tokio::time::timeout(Duration::from_secs(34), async {
        let data = tokio::time::timeout(Duration::from_secs(16), embedded(&mut browser, &target))
            .await
            .context("X 公开播放器读取超时")??;
        if let Some(article_id) = article::reference(&data, &target)? {
            let article = article::load(&mut browser, &target, article_id, &data).await?;
            return Ok(Resource::Article(article));
        }
        parse_tweet(&data, &target).map(Resource::Post)
    })
    .await
    .context("X 公开播放器读取超时，请确认此帖子能在未登录的浏览器中播放")
    .and_then(|result| result);
    let _ = tokio::time::timeout(Duration::from_secs(2), browser.close()).await;
    result
}

fn endpoint(raw: &str, host: &str, path: &str, id: &str) -> bool {
    let Ok(url) = crate::validation::parse_url(raw) else {
        return false;
    };
    url.scheme() == "https"
        && url.host_str() == Some(host)
        && url.port().is_none()
        && url.path() == path
        && url
            .query_pairs()
            .filter(|(key, _)| key == "id")
            .map(|(_, v)| v)
            .eq([id])
}

fn embed_page(raw: &str, id: &str) -> bool {
    endpoint(raw, "platform.twitter.com", "/embed/Tweet.html", id)
}

fn tweet_result(raw: &str, id: &str) -> bool {
    endpoint(raw, "cdn.syndication.twimg.com", "/tweet-result", id)
}

async fn embedded(browser: &mut HeadlessPage, target: &Post<'_>) -> Result<Value> {
    browser
        .call(
            "Network.enable",
            json!({
                "maxTotalBufferSize": 4 * 1024 * 1024, "maxResourceBufferSize": MAX_BODY_BYTES
            }),
        )
        .await?;
    // Obtain metadata without playing or preloading unselected clips.
    browser
        .call(
            "Network.setBlockedURLs",
            json!({"urls":["*://video.twimg.com/*"]}),
        )
        .await?;
    let url = format!(
        "https://platform.twitter.com/embed/Tweet.html?id={}&lang=en",
        target.id
    );
    let nav = browser
        .call_with_timeout("Page.navigate", json!({"url":url}), Duration::from_secs(9))
        .await
        .context("打开 X 官方播放器失败")?;
    ensure!(
        nav.get("errorText").is_none(),
        "浏览器无法打开 X 官方播放器"
    );
    let frame = nav["frameId"].as_str().context("无法确认 X 播放器页面")?;
    let mut traffic = MetadataTraffic::default();
    loop {
        let snapshot = browser
            .call(
                "Runtime.evaluate",
                json!({
                    "expression": "location.href", "returnByValue": true
                }),
            )
            .await?;
        let current = snapshot["result"]["value"].as_str().unwrap_or_default();
        for event in browser.take_events() {
            traffic.observe(&event, frame, |page, api| {
                embed_page(page, target.id) && tweet_result(api, target.id)
            });
        }
        if !current.is_empty() && current != "about:blank" {
            ensure!(
                embed_page(current, target.id),
                "X 播放器跳转到其他页面，请检查帖子访问权限"
            );
            for request in traffic.take_ready() {
                let Ok(response) = browser
                    .call("Network.getResponseBody", json!({"requestId":request}))
                    .await
                else {
                    continue;
                };
                let Some(body) = response_text(&response) else {
                    continue;
                };
                let data = serde_json::from_str(&body).context("X 播放器返回的数据格式无效")?;
                return Ok(data);
            }
            match traffic.rejected_status() {
                Some(429) => bail!("X 请求过于频繁，请稍后重试"),
                Some(404 | 410) => bail!("X 帖子已删除或无法公开访问"),
                Some(status) => bail!("X 官方播放器未提供此帖的公开视频（HTTP {status}）"),
                None => {}
            }
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

fn title(text: &str, author: Option<&str>, target: &Post<'_>) -> String {
    let text = text
        .split_whitespace()
        .filter(|part| !part.starts_with("https://t.co/"))
        .collect::<Vec<_>>()
        .join(" ");
    let base = if text.is_empty() {
        format!(
            "{}-{}",
            author.filter(|s| !s.is_empty()).unwrap_or("X"),
            target.id
        )
    } else {
        text
    };
    match target.index {
        Some(n) if n > 1 => format!("{base} - {n}"),
        _ => base,
    }
}

fn selected<'a>(details: &'a [Value], target: &Post<'_>) -> Result<&'a Value> {
    let mut seen = HashSet::new();
    let mut found = None;
    for (pos, item) in details.iter().enumerate() {
        if !matches!(item["type"].as_str(), Some("video" | "animated_gif")) {
            continue;
        }
        // X numbers media slots, including photos. Prefer the canonical link
        // returned with the attachment over its position in a filtered list.
        let index = if let Some(raw) = item["expanded_url"].as_str().filter(|s| !s.is_empty()) {
            let url = crate::validation::parse_url(raw)?;
            let attachment = post(&url)?;
            ensure!(attachment.id == target.id, "X 视频不属于目标帖子");
            attachment.index.unwrap_or(pos + 1)
        } else {
            pos + 1
        };
        ensure!(seen.insert(index), "X 帖子包含冲突的视频序号");
        if found.is_none() && target.index.is_none_or(|n| n == index) {
            found = Some(item);
        }
    }
    found.context("这条 X 帖子没有指定的视频，请检查链接中的视频序号")
}

fn parse_tweet(data: &Value, target: &Post<'_>) -> Result<GenericResource> {
    ensure!(
        data["__typename"] == "Tweet" && data["user"]["protected"] != true,
        "这条 X 帖子无法公开播放，可能已删除或需要登录"
    );
    ensure!(
        data["id_str"].as_str() == Some(target.id),
        "X 播放器返回了其他帖子"
    );
    let details = data["mediaDetails"]
        .as_array()
        .context("这条 X 帖子没有可公开下载的视频")?;
    let item = selected(details, target)?;
    ensure!(
        item["ext_media_availability"]["status"]
            .as_str()
            .is_none_or(|s| s.eq_ignore_ascii_case("available")),
        "该 X 视频当前不可播放"
    );
    let video = &item["video_info"];
    let formats = video["variants"]
        .as_array()
        .context("X 播放器未提供视频格式")?;
    let candidates = variants(
        formats
            .iter()
            .filter(|v| v["content_type"] == "video/mp4")
            .filter_map(|v| Some((v["url"].as_str()?, v["bitrate"].as_u64()))),
    );
    ensure!(!candidates.is_empty(), "该 X 视频没有可下载的完整 MP4 格式");
    Ok(GenericResource {
        id: target.index.map_or_else(
            || target.id.to_string(),
            |n| format!("{}-video-{n}", target.id),
        ),
        title: title(
            data["text"].as_str().unwrap_or_default(),
            data["user"]["screen_name"].as_str(),
            target,
        ),
        duration_seconds: video["duration_millis"].as_u64().map(|ms| ms / 1000),
        candidates,
        embed: None,
    })
}

fn variants<'a>(items: impl Iterator<Item = (&'a str, Option<u64>)>) -> Vec<GenericCandidate> {
    let mut seen = HashSet::new();
    items
        .filter_map(|(raw, bitrate)| {
            let url = crate::validation::parse_url(raw).ok()?;
            if url.scheme() != "https"
                || url.port().is_some()
                || url.host_str() != Some("video.twimg.com")
                || !url.path().ends_with(".mp4")
                || !seen.insert(url.to_string())
            {
                return None;
            }
            let dimensions = url.path_segments()?.find_map(|part| {
                let (w, h) = part.split_once('x')?;
                let (w, h) = (w.parse::<u32>().ok()?, h.parse::<u32>().ok()?);
                (w > 0 && h > 0).then_some((w, h))
            });
            let mut label =
                dimensions.map_or_else(|| "MP4".into(), |(w, h)| format!("{w} × {h} · MP4"));
            if let Some(rate) = bitrate.filter(|n| *n >= 1000) {
                label.push_str(&format!(" · {} kbps", rate / 1000));
            }
            let digest = format!("{:x}", Sha256::digest(url.as_str().as_bytes()));
            Some(GenericCandidate {
                id: format!("x-{}", &digest[..20]),
                label,
                height: dimensions.map_or(0, |(_, h)| h),
                url: url.into(),
                extension: "mp4".into(),
                audio_only: false,
                headers: vec![("Referer".into(), "https://x.com/".into())],
                size: None,
                transform: None,
            })
        })
        .take(16)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "1234567890123456789";
    const HIGH: &str =
        "https://video.twimg.com/amplify_video/12/vid/avc1/478x850/movie.mp4?tag=1&x=a%2Fb";
    const LOW: &str = "https://video.twimg.com/ext_tw_video/12/vid/avc1/320x568/other.mp4";

    fn entry(index: usize, url: &str) -> Value {
        json!({
            "type": "video",
            "expanded_url":format!("https://twitter.com/account/status/{ID}/video/{index}"),
            "ext_media_availability":{"status":"Available"},
            "video_info":{"duration_millis":15041,"variants":[
                {"content_type":"application/x-mpegURL","url":"https://video.twimg.com/playlist.m3u8"},
                {"content_type":"video/mp4","url":url,"bitrate":950000}
            ]}
        })
    }

    fn tweet() -> Value {
        json!({"__typename":"Tweet","id_str":ID,"text":"https://t.co/example",
            "user":{"screen_name":"account"},"mediaDetails":[entry(1,HIGH)],
            "quoted_tweet":{"mediaDetails":[entry(1,LOW)]}})
    }

    #[test]
    fn status_routes_preserve_integer_ids_and_do_not_accept_file_hosts_or_photos() {
        for path in [
            "x.com/account/status",
            "mobile.twitter.com/i/web/status",
            "m.x.com/i/status",
        ] {
            let url = Url::parse(&format!("https://{path}/{ID}/video/2/?s=20")).unwrap();
            assert_eq!(
                post(&url).unwrap(),
                Post {
                    id: ID,
                    index: Some(2)
                }
            );
        }
        for raw in [
            "https://ton.x.com/a/status/123/video/1",
            "https://x.com/i/status/123/video/0",
            "https://x.com/a/status/123/photo/1",
            "https://x.com/a/status/12.zip",
            "https://x.com/a/status/123/video/1/more",
        ] {
            assert!(post(&Url::parse(raw).unwrap()).is_err(), "{raw}");
        }
    }

    #[test]
    fn official_player_and_result_must_match_the_same_unambiguous_post() {
        assert!(embed_page(
            "https://platform.twitter.com/embed/Tweet.html?lang=en&id=123",
            "123"
        ));
        assert!(tweet_result(
            "https://cdn.syndication.twimg.com/tweet-result?id=123&lang=en&extra=1",
            "123"
        ));
        for raw in [
            "https://cdn.syndication.twimg.com/tweet-result?id=123&id=456",
            "https://cdn.syndication.twimg.com/tweet-result?id=456",
            "https://cdn.syndication.twimg.com.evil.test/tweet-result?id=123",
            "https://user@cdn.syndication.twimg.com/tweet-result?id=123",
            "http://cdn.syndication.twimg.com/tweet-result?id=123",
            "https://cdn.syndication.twimg.com:444/tweet-result?id=123",
            "https://cdn.syndication.twimg.com/other?id=123",
        ] {
            assert!(!tweet_result(raw, "123"), "{raw}");
        }
    }

    #[test]
    fn indexed_download_uses_the_requested_attachment_and_only_its_complete_mp4s() {
        let mut data = tweet();
        data["mediaDetails"] = json!([{"type":"photo"},entry(3,LOW),entry(2,HIGH)]);
        let wanted = Post {
            id: ID,
            index: Some(2),
        };
        let resource = parse_tweet(&data, &wanted).unwrap();
        assert_eq!(resource.duration_seconds, Some(15));
        assert_eq!(resource.title, format!("account-{ID} - 2"));
        assert_eq!(resource.candidates.len(), 1);
        let c = &resource.candidates[0];
        assert_eq!(c.url, HIGH);
        assert_eq!(c.height, 850);
        assert_eq!(c.label, "478 × 850 · MP4 · 950 kbps");
        assert!(parse_tweet(
            &data,
            &Post {
                id: ID,
                index: Some(1)
            }
        )
        .is_err());
        assert!(parse_tweet(
            &data,
            &Post {
                id: ID,
                index: Some(4)
            }
        )
        .is_err());
        data["mediaDetails"][2]["expanded_url"] =
            json!(format!("https://x.com/a/status/{ID}/video/3"));
        assert!(parse_tweet(
            &data,
            &Post {
                id: ID,
                index: Some(3)
            }
        )
        .is_err());
    }

    #[test]
    fn never_use_a_quote_an_unavailable_attachment_or_a_different_post() {
        let target = Post {
            id: ID,
            index: Some(1),
        };
        for (pointer, value) in [
            ("/__typename", json!("TweetTombstone")),
            ("/id_str", json!("999")),
            ("/mediaDetails", json!([])),
            (
                "/mediaDetails/0/ext_media_availability/status",
                json!("Unavailable"),
            ),
            (
                "/mediaDetails/0/expanded_url",
                json!("https://x.com/other/status/999/video/1"),
            ),
            (
                "/mediaDetails/0/video_info/variants/1/url",
                json!("https://other.test/movie.mp4"),
            ),
            (
                "/mediaDetails/0/video_info/variants/1/url",
                json!("https://video.twimg.com/movie.m3u8"),
            ),
        ] {
            let mut data = tweet();
            *data.pointer_mut(pointer).unwrap() = value;
            assert!(parse_tweet(&data, &target).is_err(), "{pointer}");
        }
    }

    #[test]
    fn unindexed_post_defaults_to_first_video_and_preserves_silent_gifs() {
        let mut data = tweet();
        data["text"] = json!("  Hello   there! https://t.co/media");
        data["mediaDetails"] = json!([{"type":"photo"},entry(2,LOW),entry(3,HIGH)]);
        data["mediaDetails"][1]["type"] = json!("animated_gif");
        data["mediaDetails"][1]["expanded_url"] = Value::Null;
        let resource = parse_tweet(
            &data,
            &Post {
                id: ID,
                index: None,
            },
        )
        .unwrap();
        assert_eq!(resource.title, "Hello there!");
        assert_eq!(resource.candidates[0].url, LOW);
        assert_eq!(
            parse_tweet(
                &data,
                &Post {
                    id: ID,
                    index: Some(2)
                }
            )
            .unwrap()
            .candidates[0]
                .url,
            LOW
        );
    }
}
