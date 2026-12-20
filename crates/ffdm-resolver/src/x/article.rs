//! X's share card contains a cover and an article ID. Only a matching
//! ArticleByTweetId response supplies the body and the attachment order.
use super::{post, variants, Post};
use crate::{
    browser::HeadlessPage,
    browser_metadata::{response_text, MetadataTraffic},
    generic::GenericResource,
};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Url;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

pub(crate) struct Article {
    pub title: String,
    pub videos: Vec<GenericResource>,
}

fn number(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 20
        && id.bytes().all(|b| b.is_ascii_digit())
        && id.parse::<u64>().is_ok_and(|n| n > 0)
}

pub(super) fn reference<'a>(data: &'a Value, target: &Post<'_>) -> Result<Option<&'a str>> {
    if data["article"].is_null() || target.index.is_some() {
        return Ok(None);
    }
    ensure!(
        data["__typename"] == "Tweet"
            && data["id_str"] == target.id
            && data["user"]["protected"] != true,
        "无法确认这篇 X 文章的公开分享帖"
    );
    let id = data["article"]["rest_id"]
        .as_str()
        .filter(|s| number(s))
        .context("X 分享帖缺少有效的文章编号")?;
    Ok(Some(id))
}

fn is_post_page(raw: &str, target: &Post<'_>) -> bool {
    Url::parse(raw).is_ok_and(|url| {
        url.scheme() == "https"
            && matches!(url.host_str(), Some("x.com" | "www.x.com"))
            && post(&url).is_ok_and(|actual| actual == *target)
    })
}

fn article_api(raw: &str, id: &str) -> bool {
    let Ok(url) = crate::validation::parse_url(raw) else {
        return false;
    };
    if url.scheme() != "https"
        || url.port().is_some()
        || !matches!(url.host_str(), Some("api.x.com" | "x.com"))
    {
        return false;
    }
    let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
    if !matches!(parts.as_slice(), ["graphql", query, "ArticleByTweetId"] |
        ["i","api","graphql",query,"ArticleByTweetId"] if !query.is_empty())
    {
        return false;
    }
    let mut vars = url.query_pairs().filter(|(k, _)| k == "variables");
    let Some((_, raw)) = vars.next() else {
        return false;
    };
    if vars.next().is_some() || raw.len() > 4096 {
        return false;
    }
    serde_json::from_str::<Value>(&raw).is_ok_and(|v| {
        let ids = [v.get("restId"), v.get("tweetId")];
        ids.iter().any(Option::is_some) && ids.into_iter().flatten().all(|actual| actual == id)
    })
}

pub(super) async fn load(
    browser: &mut HeadlessPage,
    target: &Post<'_>,
    article_id: &str,
    card: &Value,
) -> Result<Article> {
    let author = card["user"]["screen_name"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 32
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        })
        .context("X 分享帖没有提供有效的作者信息")?;
    let url = format!("https://x.com/{author}/status/{}", target.id);
    // Use the installed browser's desktop UA for the public article layout.
    let version = browser.call("Browser.getVersion", json!({})).await?;
    let agent = version["userAgent"]
        .as_str()
        .context("无法获取浏览器信息")?
        .replace("HeadlessChrome/", "Chrome/");
    browser
        .call("Network.setUserAgentOverride", json!({"userAgent":agent}))
        .await?;
    browser
        .call(
            "Network.setBlockedURLs",
            json!({"urls":["*://video.twimg.com/*","*://pbs.twimg.com/*"]}),
        )
        .await?;
    let nav = browser
        .call_with_timeout("Page.navigate", json!({"url":url}), Duration::from_secs(10))
        .await
        .context("无法打开 X 文章分享页")?;
    ensure!(nav.get("errorText").is_none(), "X 文章分享页打开失败");
    let frame = nav["frameId"].as_str().context("无法确认 X 文章页面")?;
    let mut traffic = MetadataTraffic::default();
    loop {
        let snapshot = browser
            .call(
                "Runtime.evaluate",
                json!({"expression":"location.href","returnByValue":true}),
            )
            .await?;
        for event in browser.take_events() {
            traffic.observe(&event, frame, |page, api| {
                is_post_page(page, target) && article_api(api, target.id)
            });
        }
        let current = snapshot["result"]["value"].as_str().unwrap_or_default();
        if !current.is_empty() && current != "about:blank" && !super::embed_page(current, target.id)
        {
            ensure!(
                is_post_page(current, target),
                "X 文章已跳转，请确认分享帖无需登录即可查看"
            );
            if let Some(request) = traffic.take_ready().into_iter().next() {
                let response = browser
                    .call("Network.getResponseBody", json!({"requestId":request}))
                    .await
                    .context("X 文章正文读取失败")?;
                let body = response_text(&response).context("X 文章正文过大或无效")?;
                let data: Value = serde_json::from_str(&body).context("X 文章数据格式无效")?;
                return parse(&data, target.id, article_id);
            }
            match traffic.rejected_status() {
                Some(429) => bail!("X 请求过于频繁，请稍后重试"),
                Some(status) => bail!("X 文章暂时无法公开读取（HTTP {status}）"),
                None => {}
            }
        }
        tokio::time::sleep(Duration::from_millis(180)).await;
    }
}

fn field<'a>(v: &'a Value, snake: &str, camel: &str) -> &'a Value {
    v.get(snake).unwrap_or(&v[camel])
}

fn identifier(v: &Value) -> Option<String> {
    v.as_str()
        .map(str::to_owned)
        .or_else(|| v.as_u64().map(|n| n.to_string()))
}

fn article_matches(article: &Value, id: &str) -> bool {
    let rest = article.get("rest_id").and_then(Value::as_str);
    let encoded = article.get("id").and_then(Value::as_str);
    let expected = format!("ArticleEntity:{id}");
    (rest.is_some() || encoded.is_some())
        && rest.is_none_or(|actual| actual == id)
        && encoded.is_none_or(|raw| {
            raw.len() <= 128 && STANDARD.decode(raw).is_ok_and(|b| b == expected.as_bytes())
        })
}

fn body_media(state: &Value) -> Result<Vec<String>> {
    let mut entities = HashMap::new();
    match field(state, "entity_map", "entityMap") {
        Value::Array(entries) => {
            for entry in entries {
                if let Some(k) = identifier(&entry["key"]) {
                    ensure!(
                        entities.insert(k, &entry["value"]).is_none(),
                        "X 文章包含重复的正文引用"
                    );
                }
            }
        }
        Value::Object(entries) => entities.extend(entries.iter().map(|(k, v)| (k.clone(), v))),
        _ => bail!("X 文章未提供可读取的正文媒体"),
    }
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for block in state["blocks"].as_array().context("X 文章正文缺少内容块")? {
        if block["type"] != "atomic" {
            continue;
        }
        for range in field(block, "entity_ranges", "entityRanges")
            .as_array()
            .into_iter()
            .flatten()
        {
            let Some(key) = identifier(&range["key"]) else {
                continue;
            };
            let Some(entry) = entities.get(&key) else {
                continue;
            };
            if entry["type"] != "MEDIA" {
                continue;
            }
            for item in field(&entry["data"], "media_items", "mediaItems")
                .as_array()
                .into_iter()
                .flatten()
            {
                let Some(id) = identifier(field(item, "media_id", "mediaId")).filter(|n| number(n))
                else {
                    continue;
                };
                if seen.insert(id.clone()) {
                    ids.push(id);
                }
            }
        }
    }
    Ok(ids)
}

fn parse(data: &Value, post_id: &str, article_id: &str) -> Result<Article> {
    let tweet = &data["data"]["tweet_result_by_rest_id"];
    ensure!(
        tweet["rest_id"] == post_id && tweet["result"]["__typename"] == "Tweet",
        "X 返回的文章不属于当前帖子"
    );
    let article = &tweet["result"]["article"]["article_results"]["result"];
    ensure!(
        article["__typename"] == "ArticleEntity" && article_matches(article, article_id),
        "X 返回了另一篇文章或正文不可访问"
    );
    let title = article["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(article_id)
        .to_owned();
    let mut media = HashMap::new();
    for entry in article["media_entities"]
        .as_array()
        .context("这篇 X 文章未提供媒体")?
    {
        let Some(id) = identifier(&entry["media_id"]).or_else(|| {
            entry["media_key"]
                .as_str()?
                .rsplit_once('_')
                .map(|(_, id)| id.to_owned())
        }) else {
            continue;
        };
        if !number(&id) {
            continue;
        }
        ensure!(
            media.insert(id, &entry["media_info"]).is_none(),
            "X 文章中的媒体编号存在冲突"
        );
    }
    let mut videos = Vec::new();
    for id in body_media(&article["content_state"])? {
        let Some(info) = media.get(&id) else { continue };
        if info["__typename"] != "ApiVideo" {
            continue;
        }
        let versions = info["variants"]
            .as_array()
            .context("X 文章视频缺少可选格式")?;
        let mut candidates = variants(
            versions
                .iter()
                .filter(|v| v["content_type"] == "video/mp4")
                .filter_map(|v| {
                    let raw = v["url"].as_str()?;
                    let u = Url::parse(raw).ok()?;
                    let mut segments = u.path_segments()?;
                    if !matches!(
                        segments.next(),
                        Some("amplify_video" | "ext_tw_video" | "tweet_video")
                    ) || segments.next() != Some(id.as_str())
                        || segments.next() != Some("vid")
                    {
                        return None;
                    }
                    Some((
                        raw,
                        v["bit_rate"].as_u64().or_else(|| v["bitrate"].as_u64()),
                    ))
                }),
        );
        if candidates.is_empty() {
            continue;
        }
        let index = videos.len() + 1;
        for c in &mut candidates {
            c.label = format!("视频 {index:02} · {}", c.label);
        }
        videos.push(GenericResource {
            id: format!("x-article-{article_id}-{id}"),
            title: format!("{index:02} - {title}"),
            duration_seconds: None,
            candidates,
            embed: None,
        });
    }
    ensure!(
        !videos.is_empty(),
        "这篇 X 文章正文没有可公开下载的 MP4 视频"
    );
    ensure!(
        videos.len() <= 64,
        "这篇文章包含超过 64 个视频，暂不支持一次解析"
    );
    Ok(Article { title, videos })
}

#[cfg(test)]
mod tests {
    use super::*;
    const POST: &str = "1234567890123456789";
    const ARTICLE: &str = "1122334455667788990";

    fn video(id: &str) -> Value {
        let base = format!("https://video.twimg.com/amplify_video/{id}/vid/avc1");
        json!({"media_id":id,"media_info":{"__typename":"ApiVideo","variants":[
            {"content_type":"application/x-mpegURL","url":"https://video.twimg.com/playlist.m3u8"},
            {"content_type":"video/mp4","url":format!("{base}/480x270/a.mp4?tag=1"),"bit_rate":256000},
            {"content_type":"video/mp4","url":format!("{base}/1024x576/b.mp4?tag=2"),"bit_rate":2176000}
        ]}})
    }

    fn fixture() -> Value {
        let article = json!({
            "__typename":"ArticleEntity","id":STANDARD.encode(format!("ArticleEntity:{ARTICLE}")),
            "title":"Article","cover_media_results":{"result":video("99")},
            "content_state":{
                "blocks":[
                    {"type":"unstyled","entity_ranges":[{"key":8}]},
                    {"type":"atomic","entity_ranges":[{"key":5}]},
                    {"type":"atomic","entity_ranges":[{"key":1}]},
                    {"type":"atomic","entity_ranges":[{"key":5}]},
                    {"type":"atomic","entity_ranges":[{"key":2}]}
                ],
                "entity_map":[
                    {"key":"2","value":{"type":"MEDIA","data":{"media_items":[{"media_id":"20"}]}}},
                    {"key":"8","value":{"type":"LINK","data":{"media_items":[{"media_id":"99"}]}}},
                    {"key":"1","value":{"type":"MEDIA","data":{"media_items":[{"media_id":"10"}]}}},
                    {"key":"5","value":{"type":"MEDIA","data":{"media_items":[{"media_id":"30"}]}}}
                ]
            },
            "media_entities":[video("20"),video("99"),{"media_id":"10","media_info":{"__typename":"ApiImage"}},video("30")]
        });
        json!({"data":{"tweet_result_by_rest_id":{"rest_id":POST,"result":{
            "__typename":"Tweet","article":{"article_results":{"result":article}}}}}})
    }

    #[test]
    fn share_card_must_own_the_article_and_never_replaces_an_indexed_video() {
        let mut card = json!({"__typename":"Tweet","id_str":POST,"article":{"rest_id":ARTICLE}});
        let mut target = Post {
            id: POST,
            index: None,
        };
        assert_eq!(reference(&card, &target).unwrap(), Some(ARTICLE));
        target.index = Some(1);
        assert!(reference(&card, &target).unwrap().is_none());
        target.index = None;
        card["id_str"] = json!("999");
        assert!(reference(&card, &target).is_err());
        assert!(reference(
            &json!({"quoted_tweet":{"article":{"rest_id":ARTICLE}}}),
            &target
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn accept_only_the_current_article_request_and_frame_document() {
        let mut url = Url::parse("https://api.x.com/graphql/abc/ArticleByTweetId").unwrap();
        url.query_pairs_mut()
            .append_pair("variables", &json!({"restId":POST}).to_string());
        assert!(article_api(url.as_str(), POST));
        assert!(!article_api(url.as_str(), "123"));
        assert!(!article_api(
            &url.as_str()
                .replace("api.x.com", "api.x.com.untrusted.example"),
            POST
        ));
        assert!(!article_api(
            &url.as_str().replace("ArticleByTweetId", "TweetDetail"),
            POST
        ));
        url.query_pairs_mut().append_pair("variables", "{}");
        assert!(!article_api(url.as_str(), POST));
        let target = Post {
            id: POST,
            index: None,
        };
        assert!(is_post_page(
            &format!("https://x.com/user/status/{POST}"),
            &target
        ));
        assert!(!is_post_page("https://x.com/user/status/123", &target));
        assert!(!is_post_page("https://x.com/i/flow/login", &target));
    }

    #[test]
    fn body_order_ignores_cover_quotes_photos_and_repeated_references() {
        let a = parse(&fixture(), POST, ARTICLE).unwrap();
        assert_eq!(a.videos.len(), 2);
        for (n, id) in ["30", "20"].iter().enumerate() {
            let clip = &a.videos[n];
            assert_eq!(clip.title, format!("{:02} - Article", n + 1));
            assert_eq!(clip.candidates.len(), 2);
            assert!(clip
                .candidates
                .iter()
                .all(|f| f.url.contains(&format!("/{id}/vid/"))));
            assert!(clip.candidates[1].url.ends_with("b.mp4?tag=2"));
        }
    }

    #[test]
    fn conflicting_identity_and_unrelated_video_urls_are_rejected() {
        let mut data = fixture();
        assert!(parse(&data, "999", ARTICLE).is_err());
        assert!(parse(&data, POST, "999").is_err());
        let article = &mut data["data"]["tweet_result_by_rest_id"]["result"]["article"]
            ["article_results"]["result"];
        article["media_entities"][0]["media_info"] = video("31")["media_info"].clone();
        article["media_entities"][3]["media_info"]["variants"] = json!([
            {"content_type":"video/mp4","url":"https://fake.test/amplify_video/30/vid/avc1/480x270/a.mp4"},
            {"content_type":"video/mp4","url":"https://video.twimg.com/amplify_video/30/vid/avc1/480x270/segment.m4s"}
        ]);
        assert!(parse(&data, POST, ARTICLE).is_err());
    }
}
