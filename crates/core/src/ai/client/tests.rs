use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    thread,
};

struct Reply {
    status: u16,
    body: String,
    headers: &'static str,
}
fn reply(status: u16, body: impl Into<String>) -> Reply {
    Reply {
        status,
        body: body.into(),
        headers: "",
    }
}
fn responses() -> Reply {
    reply(
        200,
        json!({"output":[],"output_text":"{\"text\":\"收到\",\"name\":\"小猫\"}"}).to_string(),
    )
}
fn chat() -> Reply {
    reply(200,json!({"choices":[{"message":{"content":[{"type":"text","text":"{\"text\":\"好\","},{"type":"text","text":"\"name\":\"小狗\"}"}]},"finish_reason":"stop"}]}).to_string())
}
struct Mock {
    base: String,
    worker: thread::JoinHandle<Vec<(String, Value)>>,
}
fn server(replies: Vec<Reply>) -> Mock {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let worker = thread::spawn(move || {
        let mut requests = Vec::new();
        for reply in replies {
            let (mut stream, _) = listener.accept().unwrap();
            let mut input = BufReader::new(&stream);
            let mut first = String::new();
            input.read_line(&mut first).unwrap();
            let mut len = 0;
            loop {
                let mut header = String::new();
                input.read_line(&mut header).unwrap();
                if header == "\r\n" {
                    break;
                }
                if let Some(n) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = n.trim().parse::<usize>().unwrap();
                }
            }
            let mut body = vec![0; len];
            input.read_exact(&mut body).unwrap();
            requests.push((
                first.split_whitespace().nth(1).unwrap().to_string(),
                serde_json::from_slice(&body).unwrap(),
            ));
            write!(
                stream,
                "HTTP/1.1 {} Mock\r\nConnection: close\r\n{}Content-Length: {}\r\n\r\n{}",
                reply.status,
                reply.headers,
                reply.body.len(),
                reply.body
            )
            .unwrap();
        }
        requests
    });
    Mock { base, worker }
}
fn call(
    address: &str,
    format: Format,
    probe: &mut Probe,
    retries: u32,
) -> Result<Suggestion, Failure> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        // 模拟服务在回环地址上，实际走 direct。
        let client = Client {
            direct: http.clone(),
            http,
        };
        client
            .recognize(
                Request {
                    address,
                    model: "mock",
                    key: "",
                    format,
                    jpeg: b"image",
                },
                probe,
                retries,
                &mut 1,
                || Ok(()),
            )
            .await
    })
}
#[test]
fn probes_falls_back_and_remembers_without_exposing_metadata() {
    for first in [
        reply(404, ""),
        reply(405, ""),
        reply(501, ""),
        reply(200, "<html>"),
        reply(200, "{}"),
    ] {
        let m = server(vec![first, chat(), chat()]);
        let mut probe = Probe::default();
        for _ in 0..2 {
            assert_eq!(
                call(&m.base, Format::Auto, &mut probe, 0).unwrap().name,
                "小狗"
            );
        }
        assert_eq!(probe.format, Some(Format::ChatCompletions));
        let req = m.worker.join().unwrap();
        assert_eq!(
            req.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
            [
                "/v1/responses",
                "/v1/chat/completions",
                "/v1/chat/completions"
            ]
        );
        assert_eq!(
            req[0].1,
            json!({"model":"mock","store":false,"input":[{"role":"user","content":[{"type":"input_text","text":PROMPT},
            {"type":"input_image","image_url":"data:image/jpeg;base64,aW1hZ2U="}]}]})
        );
        assert_eq!(
            req[1].1,
            json!({"model":"mock","messages":[{"role":"user","content":[{"type":"text","text":PROMPT},
            {"type":"image_url","image_url":{"url":"data:image/jpeg;base64,aW1hZ2U="}}]}]})
        );
    }
}
#[test]
fn explicit_suffix_overrides_selection_and_store_retry_is_remembered() {
    let m = server(vec![
        reply(400, r#"{"error":"unknown parameter store"}"#),
        responses(),
        responses(),
    ]);
    let mut probe = Probe::default();
    let address = format!("{}/responses/", m.base);
    for _ in 0..2 {
        assert_eq!(
            call(&address, Format::ChatCompletions, &mut probe, 0)
                .unwrap()
                .text,
            "收到"
        );
    }
    assert!(probe.omit_store);
    let req = m.worker.join().unwrap();
    assert!(req.iter().all(|r| r.0 == "/v1/responses"));
    assert_eq!(req[0].1["store"], false);
    assert!(req[1].1.get("store").is_none() && req[2].1.get("store").is_none());
    let m = server(vec![reply(404, "")]);
    assert_eq!(
        call(
            &format!("{}/chat/completions", m.base),
            Format::Auto,
            &mut probe,
            0
        ),
        Err(Failure::Unsupported)
    );
    assert_eq!(m.worker.join().unwrap()[0].0, "/v1/chat/completions");
}
#[test]
fn vanished_cached_endpoint_reprobes_once() {
    let m = server(vec![reply(405, ""), responses()]);
    let mut probe = Probe {
        format: Some(Format::ChatCompletions),
        omit_store: false,
    };
    call(&m.base, Format::Auto, &mut probe, 0).unwrap();
    assert_eq!(
        m.worker
            .join()
            .unwrap()
            .into_iter()
            .map(|r| r.0)
            .collect::<Vec<_>>(),
        ["/v1/chat/completions", "/v1/responses"]
    );
    assert_eq!(probe.format, Some(Format::Responses));
}
#[test]
fn failures_are_classified_without_format_switch_or_response_disclosure() {
    for (response, expected) in [
        (reply(401, "secret"), Failure::Auth),
        (reply(403, "secret"), Failure::Forbidden),
        (reply(400, "图片输入"), Failure::Image),
        (reply(400, "IMAGE"), Failure::Image),
        (reply(400, "model unavailable"), Failure::Request),
        (reply(429, ""), Failure::Limited),
        (reply(503, ""), Failure::Service),
        (
            reply(
                200,
                r#"{"output":[{"type":"message","content":[{"type":"refusal"}]}]}"#,
            ),
            Failure::Refused,
        ),
        (
            reply(200, r#"{"output":[],"status":"incomplete"}"#),
            Failure::Incomplete,
        ),
    ] {
        let m = server(vec![response]);
        assert_eq!(
            call(&m.base, Format::Auto, &mut Probe::default(), 0),
            Err(expected)
        );
        m.worker.join().unwrap();
    }
    let m = server(vec![reply(404, ""), reply(403, "")]);
    assert_eq!(
        call(&m.base, Format::Auto, &mut Probe::default(), 0),
        Err(Failure::Forbidden)
    );
    m.worker.join().unwrap();
}
#[test]
fn retries_transient_responses_respect_retry_after() {
    let mut limited = reply(429, "");
    limited.headers = "Retry-After: 0\r\n";
    let mut outage = reply(500, "");
    outage.headers = "Retry-After: 0\r\n";
    let m = server(vec![limited, outage, responses()]);
    call(&m.base, Format::Auto, &mut Probe::default(), 3).unwrap();
    assert_eq!(m.worker.join().unwrap().len(), 3);
    let mut long = reply(429, "");
    long.headers = "Retry-After: 61\r\n";
    let m = server(vec![long]);
    assert_eq!(
        call(&m.base, Format::Auto, &mut Probe::default(), 3),
        Err(Failure::Limited)
    );
    m.worker.join().unwrap();
}
#[test]
fn timeout_does_not_probe_another_format() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    // 监听但不答复，客户端应自行结束。
    assert_eq!(
        call(&base, Format::Auto, &mut Probe::default(), 0),
        Err(Failure::Timeout)
    );
}
#[test]
fn extracts_message_fragments_and_checks_refusals_before_accepting_text() {
    let text = r#"{"text":"好","name":"小猫"}"#;
    let body = json!({"output":[{"type":"reasoning"},{"type":"message","content":[{"type":"output_text","text":text}]}]});
    assert_eq!(
        parse(Format::Responses, &serde_json::to_vec(&body).unwrap())
            .unwrap()
            .text,
        "好"
    );
    for (reason, refusal, expected) in [
        ("stop", "拒绝", Failure::Refused),
        ("content_filter", "", Failure::Incomplete),
        ("length", "", Failure::Incomplete),
    ] {
        let m=server(vec![reply(200,json!({"choices":[{"finish_reason":reason,"message":{"refusal":refusal,"content":text}}]}).to_string())]);
        assert_eq!(
            call(&m.base, Format::ChatCompletions, &mut Probe::default(), 0),
            Err(expected)
        );
        m.worker.join().unwrap();
    }
}

#[test]
fn a_pause_between_formats_prevents_a_second_upload() {
    let mock = server(vec![reply(404, "")]);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let calls = std::cell::Cell::new(0);
    rt.block_on(async {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let client = Client {
            direct: http.clone(),
            http,
        };
        let result = client
            .recognize(
                Request {
                    address: &mock.base,
                    model: "mock",
                    key: "",
                    format: Format::Auto,
                    jpeg: b"x",
                },
                &mut Probe::default(),
                3,
                &mut 1,
                || {
                    calls.set(calls.get() + 1);
                    if calls.get() == 1 {
                        Ok(())
                    } else {
                        Err(Failure::Paused)
                    }
                },
            )
            .await;
        assert_eq!(result, Err(Failure::Paused));
    });
    assert_eq!(mock.worker.join().unwrap().len(), 1);
}

#[test]
fn explicit_endpoint_strips_exactly_one_path_suffix() {
    assert_eq!(
        endpoint("http://responses/responses/").unwrap(),
        ("http://responses".into(), Some(Format::Responses))
    );
}

#[test]
fn echoed_request_does_not_disable_store_or_trigger_image_warning() {
    let mock = server(vec![reply(
        400,
        r#"{"error":{"message":"invalid model"},"request":{"store":false,"input_image":"..."}}"#,
    )]);
    assert_eq!(
        call(&mock.base, Format::Auto, &mut Probe::default(), 0),
        Err(Failure::Request)
    );
    assert_eq!(mock.worker.join().unwrap().len(), 1);
}

#[test]
fn loopback_addresses_skip_the_system_proxy() {
    for url in [
        "http://127.0.0.1:3425/v1/responses",
        "http://127.8.0.1/v1",
        "http://localhost:11434/v1",
        "http://[::1]:1234/v1",
    ] {
        assert!(super::loopback(url), "{url}");
    }
    for url in ["https://api.example.com/v1", "http://192.168.1.2/v1"] {
        assert!(!super::loopback(url), "{url}");
    }
}
