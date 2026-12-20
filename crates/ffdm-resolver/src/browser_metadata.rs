//! Bounded metadata responses from the requested frame of an isolated player.
//! The site adapter must validate both the document and the API endpoint.
use base64::Engine;
use serde_json::Value;
use std::collections::HashMap;

// CDP wraps response bodies in JSON. Leave space for escaping below its 1 MiB
// message limit, including when a small compressed response expands in memory.
pub(crate) const MAX_BODY_BYTES: usize = 384 * 1024;
pub(crate) const MAX_TRACKED_REQUESTS: usize = 48;

#[derive(Default, Debug)]
pub(crate) struct MetadataTraffic {
    requests: HashMap<String, MetadataRequest>,
    ready: Vec<String>,
    accepted: usize,
    rejected: Option<u64>,
}

#[derive(Debug)]
struct MetadataRequest {
    url: String,
    response_ok: bool,
}

impl MetadataTraffic {
    pub(crate) fn observe(
        &mut self,
        event: &Value,
        frame: &str,
        matches_request: impl FnOnce(&str, &str) -> bool,
    ) {
        let params = &event["params"];
        let Some(request_id) = params["requestId"].as_str().filter(|id| id.len() <= 256) else {
            return;
        };
        match event["method"].as_str() {
            Some("Network.requestWillBeSent") => {
                self.requests.remove(request_id);
                self.ready.retain(|id| id != request_id);
                let Some(url) = params["request"]["url"].as_str() else {
                    return;
                };
                if self.accepted < MAX_TRACKED_REQUESTS
                    && params["frameId"].as_str() == Some(frame)
                    && params["documentURL"]
                        .as_str()
                        .is_some_and(|page| matches_request(page, url))
                {
                    self.accepted += 1;
                    self.requests.insert(
                        request_id.into(),
                        MetadataRequest {
                            url: url.into(),
                            response_ok: false,
                        },
                    );
                }
            }
            Some("Network.responseReceived") => {
                if let Some(request) = self.requests.get_mut(request_id) {
                    let response = &params["response"];
                    let same_request = params["frameId"].as_str() == Some(frame)
                        && response["url"].as_str() == Some(request.url.as_str())
                        && matches!(params["type"].as_str(), Some("XHR" | "Fetch"));
                    if same_request && response["status"].as_u64().is_some_and(|s| s >= 400) {
                        self.rejected = response["status"].as_u64();
                    }
                    request.response_ok = same_request
                        && response["status"].as_u64() == Some(200)
                        && response["mimeType"].as_str().is_some_and(|mime| {
                            matches!(
                                mime.split(';').next().unwrap_or("").trim(),
                                "application/json"
                                    | "text/json"
                                    | "text/plain"
                                    | "application/x-javascript"
                            )
                        });
                }
            }
            Some("Network.loadingFinished") => {
                if let Some(request) = self.requests.remove(request_id) {
                    if request.response_ok
                        && self.ready.len() < 8
                        && params["encodedDataLength"]
                            .as_f64()
                            .is_some_and(|len| len >= 0.0 && len <= MAX_BODY_BYTES as f64)
                    {
                        self.ready.push(request_id.into());
                    }
                }
            }
            Some("Network.loadingFailed") => {
                self.requests.remove(request_id);
                self.ready.retain(|id| id != request_id);
            }
            _ => {}
        }
    }

    pub(crate) fn rejected_status(&self) -> Option<u64> {
        self.rejected
    }

    #[cfg(test)]
    pub(crate) fn counts(&self) -> (usize, usize) {
        (self.requests.len(), self.accepted)
    }

    pub(crate) fn take_ready(&mut self) -> Vec<String> {
        std::mem::take(&mut self.ready)
    }
}

pub(crate) fn response_text(response: &Value) -> Option<String> {
    let body = response["body"].as_str()?;
    if response["base64Encoded"].as_bool() == Some(true) {
        if body.len() > MAX_BODY_BYTES.div_ceil(3) * 4 {
            return None;
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(body)
            .ok()?;
        (bytes.len() <= MAX_BODY_BYTES)
            .then(|| String::from_utf8(bytes).ok())
            .flatten()
    } else {
        (body.len() <= MAX_BODY_BYTES).then(|| body.to_owned())
    }
}
