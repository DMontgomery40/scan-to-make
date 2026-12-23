use serde_json::{json, Value};
use std::path::Path;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::time::{timeout, Duration};
pub const MAX_REQUEST: usize = 64 * 1024;
pub const MAX_RESPONSE: usize = 8 * 1024 * 1024;
// Intentionally excludes arbitrary local paths, Apple-only capabilities, and worker execution.
pub fn allowed(method: &str) -> bool {
    matches!(
        method,
        "status.get"
            | "jobs.list"
            | "jobs.active"
            | "objects.list"
            | "objects.get"
            | "objects.makePlate"
            | "filaments.list"
            | "filaments.save"
            | "filaments.remove"
            | "objects.create"
            | "objects.addStarter"
            | "objects.start"
            | "objects.correct"
            | "objects.delete"
            | "objects.duplicate"
            | "objects.makeFromScan"
            | "objects.locate"
            | "objects.settings.get"
            | "objects.settings.set"
            | "objects.passActivity"
            | "objects.printers"
            | "objects.filaments"
            | "objects.colourMapping"
            | "objects.selectPrinter"
            | "objects.selectPlate"
            | "objects.answerAsk"
            | "objects.answerCloseup"
            | "objects.answerReconstruction"
            | "objects.print"
            | "objects.estimate"
            | "objects.pausePrint"
            | "objects.resumePrint"
            | "objects.cancelPrint"
            | "objects.camera"
            | "objects.answerPrintConfirmation"
            | "confirmations.list"
            | "confirmations.answer"
            | "events.wait"
            | "printers.mcps"
            | "printers.installMcp"
            | "printers.updateMcp"
            | "printers.discover"
            | "printers.check"
            | "printers.obtain"
            | "printers.add"
            | "printers.remove"
            | "printers.completeSettings"
            | "printers.chooseMcp"
            | "printers.setDefault"
            | "printers.route"
            | "printers.camera"
            | "devices.list"
            | "devices.remove"
            | "pairing.create"
            | "pairing.isActive"
            | "nearby.list"
            | "nearby.answer"
            | "modelAccess.get"
            | "modelAccess.set"
            | "modelAccess.check"
            | "settings.get"
            | "settings.set"
            | "blender.status"
            | "blender.check"
            | "blender.update"
            | "cad.status"
            | "cad.setup"
    )
}
fn uuid(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 36
            && uuid::Uuid::parse_str(s).is_ok_and(|id| {
                id.is_nil()
                    || id.is_max()
                    || (id.get_variant() == uuid::Variant::RFC4122
                        && (1..=8).contains(&id.get_version_num()))
            })
    })
}
fn valid_params(method: &str, params: &Value) -> bool {
    let Some(fields) = params.as_object() else {
        return false;
    };
    match method {
        "filaments.list" => fields.is_empty(),
        "filaments.remove" => fields.len() == 1 && uuid(&params["id"]),
        "filaments.save" => {
            let invalid = regex::Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]").unwrap();
            let label = |value: &Value, max: usize| {
                value.as_str().is_some_and(|s| {
                    let s = s.trim();
                    !s.is_empty() && s.encode_utf16().count() <= max && !invalid.is_match(s)
                })
            };
            fields
                .keys()
                .all(|k| matches!(k.as_str(), "id" | "material" | "colour" | "name"))
                && params.get("id").is_none_or(uuid)
                && label(&params["material"], 48)
                && params.get("name").is_none_or(|v| label(v, 80))
                && params["colour"].as_str().is_some_and(|s| {
                    s.len() == 7
                        && s.starts_with('#')
                        && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
                })
        }
        "printers.setDefault" => {
            fields.len() == 1
                && params["destinationId"]
                    .as_str()
                    .is_some_and(|s| (1..=256).contains(&s.encode_utf16().count()))
        }
        "objects.makePlate" => {
            fields.len() == 2
                && params["destinationId"]
                    .as_str()
                    .is_some_and(|s| (1..=256).contains(&s.encode_utf16().count()))
                && params["items"].as_array().is_some_and(|items| {
                    (2..=64).contains(&items.len())
                        && items.iter().all(|item| {
                            item.as_object().is_some_and(|o| o.len() == 3)
                                && uuid(&item["id"])
                                && item["updatedAtMs"]
                                    .as_u64()
                                    .is_some_and(|n| n <= 9_007_199_254_740_991)
                                && item["filament"]
                                    .as_u64()
                                    .is_some_and(|n| (1..=64).contains(&n))
                        })
                })
        }
        _ => true,
    }
}
pub fn validate(method: &str, params: &Value) -> Result<(), String> {
    if !allowed(method) || !valid_params(method, params) {
        return Err("This operation is not available to this window.".into());
    }
    if method == "objects.correct" && params.get("photos").is_some() {
        return Err("Choose photos using the native file picker.".into());
    }
    if matches!(method, "printers.add" | "printers.check")
        && params.pointer("/printer/folder").is_some()
    {
        return Err("Choose a discovered printer through the native bridge.".into());
    }
    Ok(())
}
pub fn deadline(method: &str, params: &Value) -> u64 {
    // Allow delivery time beyond most companion deadlines. Never retry a write.
    match method {
        "objects.correct" | "printers.route" => 27_000,
        "objects.makePlate" => 180_000,
        // Its slice may take 600 s on the companion (630 s with what it reads first).
        "objects.estimate" => 632_000,
        // A model file of up to 64 MB is read, hashed and kept: 120 s on the companion (Nov 6).
        "objects.addFile" => 122_000,
        "printers.updateMcp" | "printers.installMcp" | "printers.discover" => 17_000,
        "printers.check" | "printers.obtain" => 62_000,
        "printers.add"
        | "printers.remove"
        | "printers.chooseMcp"
        | "printers.setDefault"
        | "printers.completeSettings" => 32_000,
        "objects.pausePrint" | "objects.resumePrint" | "objects.cancelPrint" => 132_000,
        // The companion starts the printer MCP to ask cad_status (40 s); Set Up returns while it installs.
        "cad.status" | "cad.setup" => 42_000,
        // Export Diagnostics may start each printer's MCP to ask for its own bundle (45 s on the companion).
        "diagnostics.bundle" => 47_000,
        "events.wait" => {
            params
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(25_000)
                .min(25_000)
                + 7_000
        }
        _ => 12_000,
    }
}
// A pre-connect failure is the only safe automatic retry. Preserve explicit
// refusals separately from timeouts, broken streams and malformed replies.
#[derive(Debug)]
pub enum Failure {
    Connect(String),
    Refused(String),
    Uncertain(String),
}
impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Self::Uncertain(message.to_owned())
    }
}
impl Failure {
    pub fn message(self) -> String {
        match self {
            Self::Connect(m) | Self::Refused(m) | Self::Uncertain(m) => m,
        }
    }
}
fn decode(bytes: &[u8], id: &str) -> Result<Value, Failure> {
    let envelope: Value =
        serde_json::from_slice(bytes).map_err(|_| "The companion returned an invalid reply.")?;
    // An answer before the request was read (`id: null`, the companion's `busy`) can only be a refusal.
    let unread = envelope["id"].is_null()
        && envelope.get("error").is_some()
        && envelope.get("result").is_none();
    if envelope["v"] != 1
        || (envelope["id"] != id && !unread)
        || envelope.get("result").is_some() == envelope.get("error").is_some()
    {
        return Err("The companion reply did not match this request.".into());
    }
    if let Some(error) = envelope.get("error") {
        let message = error["message"]
            .as_str()
            .unwrap_or("The companion refused this request.")
            .chars()
            .take(4096)
            .collect();
        return Err(match error["code"].as_str() {
            None | Some("timed-out") => Failure::Uncertain(message),
            _ => Failure::Refused(message),
        });
    }
    Ok(envelope["result"].clone())
}
pub async fn request(socket: &Path, method: &str, params: Value) -> Result<Value, Failure> {
    let id = uuid::Uuid::new_v4().to_string();
    let mut bytes = serde_json::to_vec(&json!({"v":1,"id":id,"method":method,"params":params}))
        .map_err(|_| "Invalid request.")?;
    bytes.push(b'\n');
    if bytes.len() > MAX_REQUEST {
        return Err("This request is too large. Send fewer photos or a shorter message.".into());
    }
    let work = async {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        let meta = std::fs::symlink_metadata(socket).map_err(|_| {
            Failure::Connect("The companion is not running. Start it in Settings.".into())
        })?;
        let parent = std::fs::symlink_metadata(socket.parent().ok_or("Invalid control socket.")?)
            .map_err(|_| Failure::Connect("Invalid control socket.".into()))?;
        let uid = unsafe { libc::geteuid() };
        if !meta.file_type().is_socket()
            || meta.uid() != uid
            || meta.mode() & 0o077 != 0
            || !parent.is_dir()
            || parent.uid() != uid
            || parent.mode() & 0o077 != 0
        {
            return Err("The companion socket is not private to your account.".into());
        }
        let mut stream = UnixStream::connect(socket).await.map_err(|_| {
            Failure::Connect("The companion is not answering. Refresh its status.".into())
        })?;
        if stream
            .peer_cred()
            .map_err(|_| "Cannot verify companion identity.")?
            .uid()
            != uid
        {
            return Err("The companion socket belongs to another user.".into());
        }
        stream.write_all(&bytes).await.map_err(|_| {
            "Connection lost. The operation may have been accepted; refresh before trying again."
        })?;
        let mut reader = BufReader::new(stream);
        let mut reply = Vec::new();
        loop {
            let available = reader
                .fill_buf()
                .await
                .map_err(|_| "Connection lost. Refresh before trying again.")?;
            if available.is_empty() {
                return Err("The companion closed the request. Its outcome may be unknown; refresh before trying again.".into());
            }
            let end = available.iter().position(|b| *b == b'\n');
            let count = end.map(|n| n + 1).unwrap_or(available.len());
            if reply.len() + count > MAX_RESPONSE {
                return Err("The companion reply exceeded the size limit.".into());
            }
            reply.extend_from_slice(&available[..count]);
            reader.consume(count);
            if end.is_some() {
                return decode(&reply, &id);
            }
        }
    };
    timeout(Duration::from_millis(deadline(method,&params)),work).await.map_err(|_| Failure::Uncertain("The companion did not reply in time. The operation may still finish; refresh before trying again.".into()))?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_path_and_shell_escape_hatches() {
        for method in ["objects.addFile", "doors.prepare", "shell", "fusion.report"] {
            assert!(!allowed(method));
        }
        assert!(validate("objects.correct", &json!({"photos":["/etc/passwd"]})).is_err());
        assert!(allowed("objects.answerReconstruction"));
        assert!(!allowed("objects.reconstructionPreview"));
    }
    #[test]
    fn validates_the_default_printer() {
        assert!(validate("printers.setDefault", &json!({"destinationId":"workshop"})).is_ok());
        assert!(validate("printers.setDefault", &json!({"destinationId":"x".repeat(256)})).is_ok());
        for bad in [
            json!({}),
            json!([]),
            json!({"destinationId":""}),
            json!({"destinationId":null}),
            json!({"destinationId":7}),
            json!({"destinationId":"x".repeat(257)}),
            json!({"destinationId":"workshop","id":"project"}),
        ] {
            assert!(validate("printers.setDefault", &bad).is_err(), "{bad}");
        }
        // The window outlasts the companion, as for every other printer change.
        assert_eq!(
            deadline("printers.setDefault", &json!({})),
            deadline("printers.chooseMcp", &json!({}))
        );
    }
    #[test]
    fn validates_spare_filaments() {
        let id = uuid::Uuid::new_v4().to_string();
        assert!(validate("filaments.list", &json!({})).is_ok());
        assert!(validate("filaments.list", &json!({"id":id})).is_err());
        assert!(validate("filaments.remove", &json!({"id":id})).is_ok());
        assert!(validate("filaments.remove", &json!({"id":"invalid"})).is_err());
        let mut draft = json!({"material":"PLA", "colour":"#aAbB00"});
        assert!(validate("filaments.save", &draft).is_ok());
        draft["id"] = json!(id);
        draft["name"] = json!("Walnut");
        assert!(validate("filaments.save", &draft).is_ok());
        for (key, value) in [
            ("id", json!("wrong")),
            ("name", json!(" ")),
            ("name", json!("x".repeat(81))),
            ("material", json!("a\nb")),
            ("material", json!("x".repeat(49))),
            ("colour", json!("#AAFFFF00")),
            ("colour", json!("#zzzzzz")),
            ("slot", json!(1)),
        ] {
            let mut bad = draft.clone();
            bad[key] = value;
            assert!(validate("filaments.save", &bad).is_err());
        }
    }
    #[test]
    fn validates_plate_items_and_deadline() {
        let item = json!({"id":uuid::Uuid::new_v4().to_string(),"updatedAtMs":0,"filament":1});
        let mut second = item.clone();
        second["id"] = json!(uuid::Uuid::new_v4().to_string());
        let plate = json!({"destinationId":"office","items":[item,second]});
        assert_eq!(deadline("objects.makePlate", &plate), 180_000);
        assert!(validate("objects.makePlate", &plate).is_ok());
        for (key, value) in [
            ("id", json!("bad")),
            ("updatedAtMs", json!(-1)),
            ("filament", json!(0)),
            ("filament", json!(65)),
            ("path", json!("file")),
        ] {
            let mut bad = plate.clone();
            bad["items"][0][key] = value;
            assert!(validate("objects.makePlate", &bad).is_err());
        }
        for items in [vec![item.clone()], vec![item; 65]] {
            assert!(validate(
                "objects.makePlate",
                &json!({"destinationId":"office","items":items})
            )
            .is_err());
        }
    }
    #[test]
    fn control_timeout_is_not_a_definite_refusal() {
        assert!(matches!(
            decode(
                br#"{"v":1,"id":"one","error":{"code":"timed-out","message":"slow"}}"#,
                "one"
            ),
            Err(Failure::Uncertain(_))
        ));
        assert!(matches!(
            decode(
                br#"{"v":1,"id":"one","error":{"code":"conflict","message":"slow"}}"#,
                "one"
            ),
            Err(Failure::Refused(_))
        ));
    }
    #[test]
    fn validates_request_identity() {
        assert!(decode(br#"{"v":1,"id":"other","result":{}}"#, "one").is_err());
        assert!(decode(br#"{"v":1,"id":"one","result":{},"error":{}}"#, "one").is_err());
        assert_eq!(
            decode(br#"{"v":1,"id":"one","result":{"ok":true}}"#, "one").unwrap()["ok"],
            true
        );
        // Nov 6: past its connection limit the companion answers before reading the request (no id); its sentence shows.
        assert_eq!(
            decode(br#"{"v":1,"id":null,"error":{"code":"busy","message":"Your Mac is answering too many requests at once. Try again in a moment."}}"#, "one").unwrap_err().message(),
            "Your Mac is answering too many requests at once. Try again in a moment."
        );
        assert!(decode(br#"{"v":1,"id":null,"result":{}}"#, "one").is_err());
    }
    #[test]
    fn permits_independent_confirmation_deadlines() {
        assert_eq!(deadline("objects.pausePrint", &json!({})), 132000);
        assert_eq!(
            deadline("objects.addFile", &json!({})),
            122000,
            "an import outlives the companion's 120 s, never 12 s"
        );
        assert_eq!(deadline("confirmations.answer", &json!({})), 12000);
        assert_eq!(deadline("events.wait", &json!({"timeoutMs":999999})), 32000);
        assert_eq!(
            deadline("diagnostics.bundle", &json!({})),
            47000,
            "past the companion's 45 s"
        );
    }
}
#[cfg(test)]
mod socket_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::UnixListener;
    struct Fixture {
        dir: std::path::PathBuf,
        path: std::path::PathBuf,
        listener: UnixListener,
    }
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("cp-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&dir).unwrap();
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            let path = dir.join("control.sock");
            let listener = UnixListener::bind(&path).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
            Self {
                dir,
                path,
                listener,
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
    async fn receive(stream: UnixStream) -> (UnixStream, Value) {
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        (reader.into_inner(), serde_json::from_str(&line).unwrap())
    }
    #[tokio::test]
    async fn reads_fragmented_replies() {
        let f = Fixture::new();
        let serve = async {
            let (stream, _) = f.listener.accept().await.unwrap();
            let (mut stream, q) = receive(stream).await;
            let reply =
                serde_json::to_vec(&json!({"v":1,"id":q["id"],"result":{"done":true}})).unwrap();
            for part in reply.chunks(3) {
                stream.write_all(part).await.unwrap();
            }
            stream.write_all(b"\n").await.unwrap();
        };
        let (read, _) = tokio::join!(request(&f.path, "status.get", json!({})), serve);
        assert_eq!(read.unwrap()["done"], true);
    }
    #[tokio::test]
    async fn answer_can_finish_while_control_request_is_pending() {
        let f = Fixture::new();
        let ready = tokio::sync::Notify::new();
        let serve = async {
            let (stream, _) = f.listener.accept().await.unwrap();
            let (mut pending, first) = receive(stream).await;
            assert_eq!(first["method"], "objects.pausePrint");
            ready.notify_one();
            let (stream, _) = f.listener.accept().await.unwrap();
            let (mut answer, second) = receive(stream).await;
            assert_eq!(second["method"], "confirmations.answer");
            for (s, q) in [(&mut answer, &second), (&mut pending, &first)] {
                s.write_all(
                    format!(
                        "{}\n",
                        json!({"v":1,"id":q["id"],"result":{"accepted":true}})
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            }
        };
        let answer = async {
            ready.notified().await;
            request(&f.path, "confirmations.answer", json!({})).await
        };
        let (a, b, _) = tokio::join!(
            request(&f.path, "objects.pausePrint", json!({})),
            answer,
            serve
        );
        assert!(a.is_ok());
        assert!(b.is_ok());
    }
    #[tokio::test]
    async fn disconnect_never_replays_a_mutation() {
        let f = Fixture::new();
        let serve = async {
            let (stream, _) = f.listener.accept().await.unwrap();
            let (stream, q) = receive(stream).await;
            assert_eq!(q["method"], "objects.print");
            drop(stream);
            assert!(timeout(Duration::from_millis(100), f.listener.accept())
                .await
                .is_err());
        };
        let (reply, _) = tokio::join!(request(&f.path, "objects.print", json!({})), serve);
        assert!(matches!(reply, Err(Failure::Uncertain(message)) if message.contains("unknown")));
    }
    #[tokio::test]
    async fn only_connection_failures_can_retry_even_if_remote_words_match() {
        let f = Fixture::new();
        let missing = f.dir.join("missing.sock");
        let error = request(&missing, "filaments.save", json!({}))
            .await
            .unwrap_err();
        assert!(matches!(error, Failure::Connect(_)));
        let refusal = json!({"v":1,"id":"a","error":{"code":"conflict","message":error.message()}});
        assert!(matches!(
            decode(&serde_json::to_vec(&refusal).unwrap(), "a"),
            Err(Failure::Refused(_))
        ));
    }
    #[tokio::test]
    async fn refuses_nonprivate_socket() {
        let f = Fixture::new();
        std::fs::set_permissions(&f.path, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(request(&f.path, "status.get", json!({}))
            .await
            .unwrap_err()
            .message()
            .contains("not private"));
    }
    #[tokio::test]
    async fn bounds_requests_before_connecting() {
        assert!(request(
            Path::new("/missing"),
            "objects.correct",
            json!({"note":"x".repeat(MAX_REQUEST)})
        )
        .await
        .unwrap_err()
        .message()
        .contains("too large"));
    }
    #[tokio::test]
    async fn refuses_oversized_response() {
        let f = Fixture::new();
        let serve = async {
            let (stream, _) = f.listener.accept().await.unwrap();
            let (mut stream, _) = receive(stream).await;
            let _ = stream.write_all(&vec![b'x'; MAX_RESPONSE + 1]).await;
        };
        let (reply, _) = tokio::join!(request(&f.path, "status.get", json!({})), serve);
        assert!(reply.unwrap_err().message().contains("size limit"));
    }
}
