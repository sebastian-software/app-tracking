use super::*;
use crate::client::{
    hash,
    tests::{client, values},
};
use serde_json::Value;
use std::net::TcpListener;

#[test]
fn trust_and_failure_classification_are_asset_local() {
    let resource = Resource::new("test", "https://example.com/asset", 0, &hash(b""))
        .unwrap()
        .with_platform_trust();
    let asset = agent(Duration::from_secs(60), &resource.policy);
    assert!(matches!(
        asset.config().tls_config().root_certs(),
        ureq::tls::RootCerts::PlatformVerifier
    ));
    assert!(matches!(
        crate::wire::http_config().build().tls_config().root_certs(),
        ureq::tls::RootCerts::WebPki
    ));
    for failure in [
        Failure::transport(ureq::Error::Tls("certificate")),
        Error::DownloadStorage.into(),
        Error::Integrity.into(),
    ] {
        assert_eq!(failure.delay(0, Duration::from_secs(60)), None);
    }
}

#[test]
fn shared_direct_asset_contract() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../contracts/download-retries.json"
    ))
    .unwrap();
    let resource = || Resource::new("test", "https://example.com/asset", 0, &hash(b"")).unwrap();
    for key in ["valid_agents", "invalid_agents"] {
        for label in fixture[key].as_array().unwrap() {
            assert_eq!(
                resource().with_user_agent(label.as_str().unwrap()).is_ok(),
                key == "valid_agents",
                "{label}"
            );
        }
    }
    for case in fixture["cases"].as_array().unwrap() {
        check_mirror(case);
    }
}

fn check_mirror(case: &Value) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/asset", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let options = DownloadOptions {
        timeout: Duration::from_millis(case["timeout_ms"].as_u64().unwrap_or(60_000)),
        ..Default::default()
    };
    let root = tempfile::tempdir().unwrap();
    let c = client(root.path());
    let observe = case["observe"] == true;
    if observe {
        c.set_opt_in(true).unwrap();
    }
    let mut resource = Resource::new("test", &url, 4, &hash(b"good"))
        .unwrap()
        .with_user_agent("ferriki/1.2.3")
        .unwrap()
        .reporting("rich", values());
    if case["retry"] != false {
        resource = resource.with_retries();
    }
    let finished = AtomicBool::new(false);
    let replies = case["responses"].as_array().unwrap();
    let result = std::thread::scope(|scope| {
        let mirror = scope.spawn(|| {
            let mut count = 0;
            let until = Instant::now() + options.timeout + Duration::from_secs(2);
            while !finished.load(Ordering::Acquire) && Instant::now() < until {
                let Ok((socket, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(2));
                    continue;
                };
                respond(socket, &replies[count], case);
                count += 1;
                if case["name"] == "cancel" {
                    std::thread::sleep(Duration::from_millis(50));
                    options.cancellation.cancel();
                }
            }
            count
        });
        let start = Instant::now();
        let result = if observe {
            c.download(&resource, &options)
        } else {
            download(&resource, &options)
        };
        finished.store(true, Ordering::Release);
        assert_eq!(mirror.join().unwrap(), replies.len(), "{case}: {result:?}");
        assert!(
            start.elapsed().as_millis() >= u128::from(case["wait_ms"].as_u64().unwrap_or(0)),
            "{case}"
        );
        result
    });
    match case["error"].as_str() {
        None => assert_eq!(result.unwrap().len(), 4),
        Some("HttpStatus") => assert!(
            matches!(result,Err(Error::HttpStatus(code)) if replies.last().unwrap() == code),
            "{case}: {result:?}"
        ),
        Some("Integrity") => assert!(matches!(result, Err(Error::Integrity))),
        Some("Cancelled") => assert!(matches!(result, Err(Error::Cancelled))),
        _ => panic!("{case}"),
    }
    if observe {
        let preview: Value = serde_json::from_str(&c.preview().unwrap()).unwrap();
        let total: u64 = preview["open"]
            .as_array()
            .unwrap()
            .iter()
            .chain(
                preview["batches"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .flat_map(|batch| batch["rows"].as_array().unwrap()),
            )
            .map(|row| row["count"].as_u64().unwrap())
            .sum();
        assert_eq!(total, u64::from(case["error"].is_null()), "{case}");
    } else {
        assert!(!c.directory.exists());
    }
}

fn respond(mut socket: std::net::TcpStream, reply: &Value, case: &Value) {
    socket.set_nonblocking(false).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let mut request = Vec::new();
    let mut byte = [0];
    while !request.ends_with(b"\r\n\r\n") {
        socket.read_exact(&mut byte).unwrap();
        request.push(byte[0]);
    }
    let headers = String::from_utf8(request).unwrap().to_ascii_lowercase();
    assert!(headers.starts_with("get /asset http/1.1\r\n"));
    assert!(headers.contains("\r\nuser-agent: ferriki/1.2.3\r\n"));
    for line in headers.lines().skip(1).filter(|s| !s.is_empty()) {
        let (name, _) = line.split_once(':').unwrap();
        assert!(
            matches!(
                name,
                "host" | "accept" | "accept-encoding" | "connection" | "user-agent"
            ),
            "{line}"
        );
    }
    if reply == "reset" {
        return;
    }
    let status = reply.as_u64().unwrap_or(200);
    let extra = case["after"]
        .as_str()
        .map(|s| format!("Retry-After: {s}\r\n"))
        .unwrap_or_default();
    let body = if reply == "partial" {
        "go"
    } else if case["name"] == "digest" {
        "oops"
    } else {
        "good"
    };
    write!(
        socket,
        "HTTP/1.1 {status} Fixture\r\nContent-Length: 4\r\nConnection: close\r\n{extra}\r\n{body}"
    )
    .unwrap();
}
