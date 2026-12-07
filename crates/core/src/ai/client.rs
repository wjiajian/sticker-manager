//! 只向接口发送固定提示词和图片；服务端返回的内容不进入错误消息。
use super::{Suggestion, parse_suggestion};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::{Duration, SystemTime};

const PROMPT: &str = "请只返回一个 JSON 对象 {\"text\":\"…\",\"name\":\"…\"}。text 原样抄录图上已有的文字，没有文字就填空字符串。name 用 2 到 12 个字简短描述表情，例如猫咪震惊。";
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Format {
    #[default]
    Auto,
    Responses,
    ChatCompletions,
}
impl Format {
    fn path(self) -> &'static str {
        match self {
            Self::ChatCompletions => "/chat/completions",
            _ => "/responses",
        }
    }
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Probe {
    pub format: Option<Format>,
    pub omit_store: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    Picture,
    Address,
    Network,
    Timeout,
    Auth,
    Forbidden,
    Limited,
    Service,
    Unsupported,
    Image,
    Request,
    Shape,
    Refused,
    Incomplete,
    Parse,
    Cancelled,
    Paused,
}
impl Failure {
    pub fn message(self) -> &'static str {
        match self {
            Self::Picture => "无法读取表情原图",
            Self::Address => "请填写有效的 HTTP 或 HTTPS 接口地址",
            Self::Network => "无法连接识别接口，请检查网络和地址",
            Self::Timeout => "识别请求超时",
            Self::Auth => "API Key 无效，请检查凭据",
            Self::Forbidden => "接口拒绝访问，请检查 API Key 的权限",
            Self::Limited => "请求过于频繁，请稍后再试",
            Self::Service => "识别服务暂时不可用",
            Self::Unsupported => "接口不支持这种请求格式",
            Self::Image => "这个模型可能不支持图片输入",
            Self::Request => "接口未接受识别请求，请检查模型名和配置",
            Self::Shape | Self::Parse => "无法解析识别结果",
            Self::Refused => "模型拒绝识别这张图片",
            Self::Incomplete => "模型返回的识别结果不完整",
            Self::Paused => "识别已暂停",
            Self::Cancelled => "已取消识别",
        }
    }
}
pub fn endpoint(address: &str) -> Result<(String, Option<Format>), Failure> {
    let url = url::Url::parse(address.trim()).map_err(|_| Failure::Address)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Failure::Address);
    }
    let address = url.as_str().trim_end_matches('/');
    for format in [Format::Responses, Format::ChatCompletions] {
        if url.path().trim_end_matches('/').ends_with(format.path())
            && let Some(base) = address.strip_suffix(format.path())
        {
            return Ok((base.into(), Some(format)));
        }
    }
    Ok((address.into(), None))
}
fn parse(format: Format, bytes: &[u8]) -> Result<Suggestion, Failure> {
    let obj: Value = serde_json::from_slice(bytes).map_err(|_| Failure::Shape)?;
    let mut text = String::new();
    if format == Format::Responses {
        if obj["status"] == "incomplete" {
            return Err(Failure::Incomplete);
        }
        let output = obj["output"].as_array().ok_or(Failure::Shape)?;
        for item in output.iter().filter(|item| item["type"] == "message") {
            for part in item["content"].as_array().into_iter().flatten() {
                if part["type"] == "refusal" {
                    return Err(Failure::Refused);
                }
                if part["type"] == "output_text" {
                    text.push_str(part["text"].as_str().unwrap_or_default());
                }
            }
        }
        if let Some(top) = obj["output_text"].as_str() {
            text = top.into();
        }
    } else {
        let choice = &obj["choices"][0];
        if matches!(
            choice["finish_reason"].as_str(),
            Some("content_filter" | "length")
        ) {
            return Err(Failure::Incomplete);
        }
        let msg = &choice["message"];
        if msg["refusal"].as_str().is_some_and(|s| !s.is_empty()) {
            return Err(Failure::Refused);
        }
        match &msg["content"] {
            Value::String(s) => text.push_str(s),
            Value::Array(parts) => {
                for part in parts {
                    if part["type"] == "text" {
                        text.push_str(part["text"].as_str().unwrap_or_default())
                    }
                }
            }
            _ => return Err(Failure::Shape),
        }
    }
    parse_suggestion(&text).ok_or(Failure::Parse)
}

pub struct Client {
    http: reqwest::Client,
    // 本机接口（Ollama、LM Studio、本地网关）不走系统代理：代理软件常把回环地址也接过去，
    // 服务没开时还会把连接失败报成 5xx。
    direct: reqwest::Client,
}
fn loopback(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .is_some_and(|url| match url.host() {
            Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            None => false,
        })
}
pub struct Request<'a> {
    pub address: &'a str,
    pub model: &'a str,
    pub format: Format,
    pub key: &'a str,
    pub jpeg: &'a [u8],
}
struct ResponseError {
    kind: Failure,
    retry_after: Option<Duration>,
    store: bool,
}
impl From<Failure> for ResponseError {
    fn from(kind: Failure) -> Self {
        Self {
            kind,
            retry_after: None,
            store: false,
        }
    }
}
fn network(error: reqwest::Error) -> ResponseError {
    if error.is_timeout() {
        Failure::Timeout
    } else {
        Failure::Network
    }
    .into()
}

// 只看错误消息和参数名，避免服务回显整个请求时误判并放宽 store 设置。
fn bad_request(bytes: &[u8]) -> (String, bool) {
    let json = serde_json::from_slice::<Value>(bytes).ok();
    let message = match json.as_ref() {
        Some(body) => body
            .pointer("/error/message")
            .or_else(|| body.get("message"))
            .or_else(|| body.get("error"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        None => String::from_utf8_lossy(bytes).into_owned(),
    }
    .to_ascii_lowercase();
    let store = json
        .as_ref()
        .is_some_and(|v| v.pointer("/error/param").is_some_and(|p| p == "store"))
        || message
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|word| word == "store");
    (message, store)
}

impl Client {
    pub fn new() -> Result<Self, Failure> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let builder = || {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .redirect(reqwest::redirect::Policy::none())
        };
        let http = builder().build().map_err(|_| Failure::Network)?;
        let direct = builder().no_proxy().build().map_err(|_| Failure::Network)?;
        Ok(Self { http, direct })
    }

    async fn post(
        &self,
        url: &str,
        req: &Request<'_>,
        format: Format,
        image: &str,
        store: bool,
    ) -> Result<Suggestion, ResponseError> {
        let mut body = if format == Format::Responses {
            json!({"model":req.model,"input":[{"role":"user","content":[{"type":"input_text","text":PROMPT},{"type":"input_image","image_url":image}]}]})
        } else {
            json!({"model":req.model,"messages":[{"role":"user","content":[{"type":"text","text":PROMPT},{"type":"image_url","image_url":{"url":image}}]}]})
        };
        if store {
            body["store"] = false.into();
        }
        let http = if loopback(url) {
            &self.direct
        } else {
            &self.http
        };
        let mut request = http
            .post(url)
            .header("content-type", "application/json")
            .body(body.to_string());
        if !req.key.is_empty() {
            request = request.bearer_auth(req.key);
        }
        let response = request.send().await.map_err(network)?;
        let status = response.status();
        let retry_after = response
            .headers()
            .get("retry-after")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| {
                s.parse::<u64>().ok().map(Duration::from_secs).or_else(|| {
                    httpdate::parse_http_date(s)
                        .ok()?
                        .duration_since(SystemTime::now())
                        .ok()
                })
            });
        let bytes = response.bytes().await.map_err(network)?;
        if status.is_success() {
            return parse(format, &bytes).map_err(Into::into);
        }
        let (detail, rejects_store) = if status.as_u16() == 400 {
            bad_request(&bytes)
        } else {
            (String::new(), false)
        };
        let kind = match status.as_u16() {
            401 => Failure::Auth,
            403 => Failure::Forbidden,
            404 | 405 | 501 => Failure::Unsupported,
            429 => Failure::Limited,
            500..=599 => Failure::Service,
            400 if detail.contains("image") || detail.contains("图片") => Failure::Image,
            _ => Failure::Request,
        };
        Err(ResponseError {
            kind,
            retry_after,
            store: rejects_store,
        })
    }

    pub async fn recognize(
        &self,
        req: Request<'_>,
        probe: &mut Probe,
        retries: u32,
        attempts: &mut u32,
        before_send: impl Fn() -> Result<(), Failure>,
    ) -> Result<Suggestion, Failure> {
        let (base, fixed) = endpoint(req.address)?;
        let auto = fixed.is_none() && req.format == Format::Auto;
        let mut remembered = auto && probe.format.is_some();
        let mut format = fixed
            .or(if auto { probe.format } else { Some(req.format) })
            .unwrap_or(Format::Responses);
        let image = format!("data:image/jpeg;base64,{}", STANDARD.encode(req.jpeg));
        let mut omit_store = probe.omit_store;
        *attempts = 1;
        loop {
            before_send()?;
            let store = format == Format::Responses && !omit_store;
            match self
                .post(
                    &format!("{base}{}", format.path()),
                    &req,
                    format,
                    &image,
                    store,
                )
                .await
            {
                Ok(result) => {
                    probe.format = Some(format);
                    probe.omit_store = omit_store;
                    return Ok(result);
                }
                Err(e) if store && e.store => {
                    omit_store = true;
                }
                Err(e) if remembered && e.kind == Failure::Unsupported => {
                    probe.format = None;
                    remembered = false;
                    format = Format::Responses;
                }
                Err(e)
                    if auto
                        && !remembered
                        && format == Format::Responses
                        && matches!(e.kind, Failure::Unsupported | Failure::Shape) =>
                {
                    format = Format::ChatCompletions;
                }
                Err(e)
                    if matches!(
                        e.kind,
                        Failure::Limited | Failure::Service | Failure::Network | Failure::Timeout
                    ) && *attempts <= retries =>
                {
                    let delay = e
                        .retry_after
                        .unwrap_or_else(|| Duration::from_secs(1 << (*attempts - 1)));
                    if delay > Duration::from_secs(60) {
                        return Err(e.kind);
                    }
                    tokio::time::sleep(delay).await;
                    *attempts += 1;
                }
                Err(e) => return Err(e.kind),
            }
        }
    }
}

#[cfg(test)]
mod tests;
