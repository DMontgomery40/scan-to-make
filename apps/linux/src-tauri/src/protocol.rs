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
            | "filaments.lab"
            | "filaments.list"
            | "filaments.presets"
            | "filaments.import"
            | "printers.filaments"
            | "printers.setSlot"
            | "filaments.save"
            | "filaments.remove"
            | "objects.create"
            | "objects.addStarter"
            | "objects.start"
            | "objects.cancelPass"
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
            | "objects.cachedEstimate"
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
// The editor and native boundary share the numeric ranges in the companion contract.
fn valid_slicer_settings(value: &Value) -> bool {
    static RULES: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("../../src/filament-fields.json")).unwrap()
    });
    let Some(settings) = value.as_object() else {
        return false;
    };
    let ordered = |a: &str, b: &str| {
        value[a]
            .as_f64()
            .zip(value[b].as_f64())
            .is_none_or(|(x, y)| x <= y)
    };
    settings.iter().all(|(key, v)| {
        if key == "wipe" {
            return v.is_null() || v.is_boolean();
        }
        let Some(rule) = RULES.get(key) else {
            return false;
        };
        (rule["nullable"] == true && v.is_null())
            || v.as_f64().is_some_and(|n| {
                n >= rule["min"].as_f64().unwrap()
                    && n <= rule["max"].as_f64().unwrap()
                    && (rule["integer"] != true || n.fract() == 0.0)
            })
    }) && ordered("nozzleTempMin", "nozzleTempMax")
        && ordered("nozzleTemp", "nozzleTempMax")
        && ordered("nozzleTempInitial", "nozzleTempMax")
        && ordered("fanMinSpeed", "fanMaxSpeed")
}
fn valid_params(method: &str, params: &Value) -> bool {
    let Some(fields) = params.as_object() else {
        return false;
    };
    let bounded = |v: &Value, min, max| {
        v.as_str()
            .is_some_and(|s| (min..=max).contains(&s.encode_utf16().count()))
    };
    let destination = |v: &Value| bounded(v, 1, 256);
    match method {
        "filaments.presets" | "filaments.import" => fields.iter().all(|(k, v)| match k.as_str() {
            "destinationId" => destination(v),
            "material" if method == "filaments.presets" => bounded(v, 0, 48),
            "query" if method == "filaments.presets" => bounded(v, 0, 120),
            "presetIds" if method == "filaments.import" => v
                .as_array()
                .is_some_and(|ids| ids.len() <= 128 && ids.iter().all(|id| bounded(id, 1, 200))),
            _ => false,
        }),
        "printers.filaments" => fields.len() == 1 && destination(&params["destinationId"]),
        "printers.setSlot" => {
            let external = params["external"] == true;
            destination(&params["destinationId"])
                && (external || (fields.contains_key("amsId") && fields.contains_key("trayId")))
                && ((params["clear"] == true) != fields.contains_key("libraryFilamentId"))
                && fields.iter().all(|(k, v)| match k.as_str() {
                    "destinationId" => true,
                    "libraryFilamentId" => uuid(v),
                    "clear" | "external" => v.is_boolean(),
                    "amsId" => !external && v.as_u64().is_some_and(|n| n <= 135),
                    "trayId" => !external && v.as_u64().is_some_and(|n| n <= 8),
                    "nozzle" => external && matches!(v.as_str(), Some("main" | "deputy")),
                    _ => false,
                })
        }
        "objects.estimate" | "objects.cachedEstimate" | "objects.print" => {
            params.get("libraryFilamentId").is_none_or(uuid)
                && params.get("libraryFilamentIds").is_none_or(|v| {
                    v.as_array().is_some_and(|ids| {
                        (1..=64).contains(&ids.len())
                            && ids.iter().all(|id| id.is_null() || uuid(id))
                    })
                })
        }
        "filaments.lab" => {
            let action = params["action"].as_str().unwrap_or_default();
            let token = |v: &Value| {
                v.as_str().is_some_and(|s| {
                    s.len() == 64 && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
                })
            };
            let valid_setup = |v: &Value| {
                v.as_object().is_some_and(|map| {
                    (1..=32).contains(&map.len())
                        && map.iter().all(|(k, val)| {
                            (1..=48).contains(&k.len())
                                && k.bytes()
                                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                                && val.as_str().is_some_and(|s| {
                                    !s.trim().is_empty()
                                        && (1..=128).contains(&s.encode_utf16().count())
                                })
                        })
                })
            };
            let valid_history = |v: &Value| {
                v.as_array().is_some_and(|items| {
                    (1..=3).contains(&items.len())
                        && items.iter().all(|item| {
                            item.as_object().is_some_and(|o| o.len() == 2)
                                && bounded(&item["followUp"], 1, 512)
                                && bounded(&item["reply"], 1, 1200)
                        })
                })
            };
            let required = match action {
                "list" => true,
                "ask" | "addTool" | "removeTool" => destination(&params["destinationId"])
                    && token(&params["printerToken"]) && match action {
                        "ask" => bounded(&params["question"], 1, 5000)
                            && fields.contains_key("followUp") == fields.contains_key("reply"),
                        "addTool" => bounded(&params["label"], 1, 96)
                            && matches!(params["availability"].as_str(), Some("spare" | "installed")),
                        _ => uuid(&params["id"]),
                    },
                "feeds" => destination(&params["destinationId"]) && token(&params["printerToken"]),
                "link" => destination(&params["destinationId"])
                    && token(&params["printerToken"])
                    && token(&params["token"])
                    && token(&params["feedToken"]),
                "unlink" | "renew" => destination(&params["destinationId"])
                    && token(&params["printerToken"])
                    && token(&params["token"]),
                "enable" => params["enabled"].is_boolean(),
                "remove" => uuid(&params["id"]),
                "project" | "record" => destination(&params["destinationId"])
                    && token(&params["token"]) && bounded(&params["test"], 1, 48)
                    && (action == "project" || (bounded(&params["readings"], 1, 8192)
                        && bounded(&params["source"], 1, 128) && bounded(&params["conditions"], 1, 240))),
                _ => false,
            };
            required && fields.iter().all(|(k, v)| match k.as_str() {
                "action" => true,
                "destinationId" => destination(v),
                "id" => matches!(action, "remove" | "removeTool"),
                "printerToken" => matches!(
                    action,
                    "ask" | "addTool" | "removeTool" | "feeds" | "link" | "unlink" | "renew"
                ),
                "label" | "availability" => action == "addTool",
                "diameterMm" => action == "addTool" && v.as_f64().is_some_and(|x| (0.01..=10.0).contains(&x)),
                "question" => action == "ask",
                "followUp" => action == "ask" && bounded(v, 1, 512),
                "reply" => action == "ask" && bounded(v, 1, 1200),
                "history" => {
                    action == "ask"
                        && fields.contains_key("followUp")
                        && fields.contains_key("reply")
                        && valid_history(v)
                }
                "token" => matches!(action, "project" | "record" | "ask" | "link" | "unlink" | "renew") && token(v),
                "feedToken" => action == "link" && token(v),
                "enabled" => action == "enable",
                "test" => matches!(action, "project" | "record"),
                "partnerToken" => matches!(action, "project" | "record") && token(v),
                "source" | "conditions" | "readings" => action == "record",
                "setup" => action == "record" && valid_setup(v),
                "projectId" => action == "record" && uuid(v),
                _ => false,
            })
        }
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
            label(&params["material"], 48)
                && params["colour"].as_str().is_some_and(|s| {
                    matches!(s.len(), 7 | 9)
                        && s.starts_with('#')
                        && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
                })
                && fields.iter().all(|(k, v)| match k.as_str() {
                    "material" | "colour" => true,
                    "id" => uuid(v),
                    "name" => label(v, 80),
                    "vendor" => label(v, 64),
                    "finish" => label(v, 48),
                    "basePreset" => label(v, 200),
                    "notes" => label(v, 240),
                    "filamentId" => v.as_str().is_some_and(|s| {
                        (1..=32).contains(&s.trim().len())
                            && s.trim()
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                    }),
                    "source" => matches!(v.as_str(), Some("manual" | "preset" | "slicer-import")),
                    "opacity" => matches!(v.as_str(), Some("opaque" | "translucent" | "clear")),
                    "settings" => valid_slicer_settings(v),
                    _ => false,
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
    if matches!(method, "objects.correct" | "objects.makeFromScan") && params.get("photos").is_some() {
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
        "printers.route" if params["setup"] == true => 200_000,
        "objects.correct" | "printers.route" | "printers.setDefault" => 35_000,
        "filaments.lab" if params["action"] == "ask" => 255_000,
        "filaments.lab" | "filaments.identify" | "filaments.import" | "filaments.presets" | "printers.filaments" | "printers.setSlot" => {
            132_000
        }
        "objects.filaments" | "objects.colourMapping" => 100_000,
        "objects.selectPlate" => 85_000,
        "objects.makeFromScan" => 70_000,
        "objects.camera" | "printers.camera" => 30_000,
        "objects.makePlate" => 190_000,
        // Its slice may take 600 s on the companion (630 s with what it reads first).
        "objects.estimate" => 640_000,
        // Lookup and print verification may cold-start the MCP and verify receipts (135 s on the companion).
        "objects.cachedEstimate" | "objects.print" => 140_000,
        // A model file of up to 64 MB is read, hashed and kept: 120 s on the companion.
        "objects.addFile" => 130_000,
        "printers.updateMcp" | "printers.installMcp" | "printers.discover" => 25_000,
        "printers.check" | "printers.obtain" => 62_000,
        "printers.add"
        | "printers.remove"
        | "printers.chooseMcp"
        | "printers.completeSettings" => 35_000,
        // The printer's confirmation question may stay open 10 min (730 s on the companion).
        "objects.pausePrint" | "objects.resumePrint" | "objects.cancelPrint" => 740_000,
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
        assert!(validate(
            "printers.setDefault",
            &json!({"destinationId":"x".repeat(256)})
        )
        .is_ok());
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
    fn calibration_tools_and_questions_are_scoped_to_the_chosen_printer() {
        let id = uuid::Uuid::new_v4().to_string();
        let t = "f".repeat(64);
        for args in [
            json!({"action":"addTool","destinationId":"a","printerToken":t,"label":"Fine","diameterMm":0.25,"availability":"spare"}),
            json!({"action":"removeTool","destinationId":"a","printerToken":t,"id":id}),
            json!({"action":"ask","destinationId":"a","printerToken":t,"question":"What clearance?"}),
            json!({"action":"ask","destinationId":"a","printerToken":t,"token":t,"question":"What clearance?","followUp":"Orientation?","reply":"Flat"}),
        ] {
            assert!(validate("filaments.lab", &args).is_ok(), "{args}");
            let mut wrong = args.clone();
            wrong["printerToken"] = json!("wrong");
            assert!(validate("filaments.lab", &wrong).is_err());
        }
        assert!(validate("filaments.lab", &json!({"action":"ask","destinationId":"a","printerToken":t,"question":"Which?","reply":"test"})).is_err());
        let pair = json!({"followUp":"Orientation?","reply":"Flat"});
        assert!(validate("filaments.lab", &json!({
            "action":"ask","destinationId":"a","printerToken":t,"question":"What clearance?",
            "followUp":"Load?","reply":"Light","history":[pair, pair, pair]
        })).is_ok());
        for bad_history in [
            json!({"action":"ask","destinationId":"a","printerToken":t,"question":"What clearance?","history":[pair]}),
            json!({"action":"ask","destinationId":"a","printerToken":t,"question":"What clearance?","followUp":"Load?","reply":"Light","history":[]}),
            json!({"action":"ask","destinationId":"a","printerToken":t,"question":"What clearance?","followUp":"Load?","reply":"Light","history":[pair, pair, pair, pair]}),
            json!({"action":"ask","destinationId":"a","printerToken":t,"question":"What clearance?","followUp":"Load?","reply":"Light","history":[{"followUp":"Orientation?","reply":"Flat","extra":1}]}),
            json!({"action":"ask","destinationId":"a","printerToken":t,"question":"What clearance?","followUp":"Load?","reply":"Light","history":[{"followUp":"x".repeat(513),"reply":"Flat"}]}),
            json!({"action":"ask","destinationId":"a","printerToken":t,"question":"What clearance?","followUp":"Load?","reply":"Light","history":[{"followUp":"Orientation?","reply":"x".repeat(1201)}]}),
        ] {
            assert!(validate("filaments.lab", &bad_history).is_err(), "{bad_history}");
        }
        assert!(deadline("filaments.lab",&json!({"action":"ask"})) > 240_000);
    }
    #[test]
    fn lab_setup_specimens_feeds_linking_and_renew_allowlist() {
        let project_id = uuid::Uuid::new_v4().to_string();
        let printer = "a".repeat(64);
        let spool = "b".repeat(64);
        let feed = "c".repeat(64);
        let upper = "A".repeat(64);

        // feeds: exact keys only
        assert!(validate(
            "filaments.lab",
            &json!({"action":"feeds","destinationId":"p","printerToken":printer})
        )
        .is_ok());
        for bad in [
            json!({"action":"feeds","destinationId":"p","printerToken":upper}),
            json!({"action":"feeds","destinationId":"p","printerToken":printer,"token":spool}),
            json!({"action":"feeds","printerToken":printer}),
        ] {
            assert!(validate("filaments.lab", &bad).is_err(), "{bad}");
        }

        // link: exact keys only
        assert!(validate(
            "filaments.lab",
            &json!({"action":"link","destinationId":"p","printerToken":printer,"token":spool,"feedToken":feed})
        )
        .is_ok());
        for bad in [
            json!({"action":"link","destinationId":"p","printerToken":printer,"token":spool}),
            json!({"action":"link","destinationId":"p","printerToken":printer,"token":spool,"feedToken":upper}),
            json!({"action":"link","destinationId":"p","printerToken":printer,"token":spool,"feedToken":feed,"extra":true}),
        ] {
            assert!(validate("filaments.lab", &bad).is_err(), "{bad}");
        }

        // unlink & renew: exact keys only
        for action in ["unlink", "renew"] {
            assert!(validate(
                "filaments.lab",
                &json!({"action":action,"destinationId":"p","printerToken":printer,"token":spool})
            )
            .is_ok());
            for bad in [
                json!({"action":action,"destinationId":"p","printerToken":printer}),
                json!({"action":action,"destinationId":"p","printerToken":printer,"token":upper}),
                json!({"action":action,"destinationId":"p","printerToken":printer,"token":spool,"feedToken":feed}),
            ] {
                assert!(validate("filaments.lab", &bad).is_err(), "{bad}");
            }
        }

        // record with optional setup and projectId
        let base_record = json!({
            "action": "record",
            "destinationId": "p",
            "token": spool,
            "test": "clearance",
            "source": "Calipers 0.01 mm",
            "conditions": "0.4 mm nozzle",
            "readings": "0.2, 0.21"
        });
        assert!(validate("filaments.lab", &base_record).is_ok());
        let mut with_both = base_record.clone();
        with_both["setup"] = json!({"nozzle": "0.4", "orientation": "flat"});
        with_both["projectId"] = json!(project_id);
        assert!(validate("filaments.lab", &with_both).is_ok());

        // invalid setup / projectId / cross-action leakage
        for bad in [
            json!({"action":"record","destinationId":"p","token":spool,"test":"clearance","source":"s","conditions":"c","readings":"1","setup":{}}),
            json!({"action":"record","destinationId":"p","token":spool,"test":"clearance","source":"s","conditions":"c","readings":"1","setup":{"nozzle":"   "}}),
            json!({"action":"record","destinationId":"p","token":spool,"test":"clearance","source":"s","conditions":"c","readings":"1","setup":{"bad key":"0.4"}}),
            json!({"action":"record","destinationId":"p","token":spool,"test":"clearance","source":"s","conditions":"c","readings":"1","setup":{"nozzle":0.4}}),
            json!({"action":"record","destinationId":"p","token":spool,"test":"clearance","source":"s","conditions":"c","readings":"1","projectId":"not-a-uuid"}),
            json!({"action":"project","destinationId":"p","token":spool,"test":"clearance","projectId":project_id}),
            json!({"action":"project","destinationId":"p","token":spool,"test":"clearance","setup":{"nozzle":"0.4"}}),
        ] {
            assert!(validate("filaments.lab", &bad).is_err(), "{bad}");
        }
    }
    #[test]
    fn filament_controls_accept_only_structured_inputs() {
        let id = uuid::Uuid::new_v4().to_string();
        for (method, args) in [
            (
                "filaments.presets",
                json!({"material":"PLA","query":"Silk"}),
            ),
            ("filaments.import", json!({"presetIds":["PLA"]})),
            ("printers.filaments", json!({"destinationId":"h3c"})),
            (
                "printers.setSlot",
                json!({"destinationId":"h3c","amsId":0,"trayId":8,"libraryFilamentId":id}),
            ),
            (
                "printers.setSlot",
                json!({"destinationId":"h3c","external":true,"nozzle":"deputy","clear":true}),
            ),
        ] {
            assert!(validate(method, &args).is_ok());
            assert!(validate(method, &json!({"path":"/tmp"})).is_err());
        }
        assert!(validate(
            "printers.setSlot",
            &json!({"destinationId":"h","amsId":0,"trayId":9,"clear":true})
        )
        .is_err());
        for method in ["objects.estimate", "objects.cachedEstimate", "objects.print"] {
            assert!(validate(method, &json!({"libraryFilamentIds":[null,id]})).is_ok());
            assert!(validate(method, &json!({"libraryFilamentId":id})).is_ok());
            assert!(validate(method, &json!({"libraryFilamentIds":["bad"]})).is_err());
        }
        assert_eq!(deadline("objects.cachedEstimate", &json!({})), 140_000);
        assert_eq!(deadline("objects.print", &json!({})), 140_000);
    }
    #[test]
    fn rich_spool_settings_and_opacity() {
        let mut args = json!({"material":"PETG","colour":"#00AAFF80","opacity":"translucent","vendor":"Test","source":"preset","basePreset":"Test PETG","settings":{"wipe":false,"pressureAdvance":null,"flowRatio":0.96}});
        assert!(validate("filaments.save", &args).is_ok());
        args["colour"] = json!("#00000000");
        args["opacity"] = json!("clear");
        assert!(validate("filaments.save", &args).is_ok());
        for bad in [
            json!({"fanMinSpeed":90,"fanMaxSpeed":80}),
            json!({"nozzleTempMin":250,"nozzleTempMax":220}),
            json!({"nozzleTemp":351}),
            json!({"wipe":1}),
            json!({"density":null}),
            json!({"other":0}),
        ] {
            args["settings"] = bad;
            assert!(validate("filaments.save", &args).is_err());
        }
    }
    #[test]
    fn photo_paths_are_native_only() {
        assert!(validate("filaments.identify", &json!({"path":"/tmp/file.jpg"})).is_err());
        assert!(deadline("filaments.identify", &json!({})) > 120_000);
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
            ("colour", json!("#AAFFFF0")),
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
        assert_eq!(deadline("objects.makePlate", &plate), 190_000);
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
        assert_eq!(deadline("objects.pausePrint", &json!({})), 740_000);
        assert_eq!(deadline("objects.resumePrint", &json!({})), 740_000);
        assert_eq!(deadline("objects.cancelPrint", &json!({})), 740_000);
        assert_eq!(deadline("objects.filaments", &json!({})), 100_000);
        assert_eq!(deadline("objects.colourMapping", &json!({})), 100_000);
        assert_eq!(deadline("objects.selectPlate", &json!({})), 85_000);
        assert_eq!(deadline("objects.makeFromScan", &json!({})), 70_000);
        assert_eq!(deadline("objects.camera", &json!({})), 30_000);
        assert_eq!(deadline("printers.camera", &json!({})), 30_000);
        assert_eq!(
            deadline("objects.addFile", &json!({})),
            130_000,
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
    async fn start_preserves_explicit_capture_consent_only_when_supplied() {
        let f = Fixture::new();
        let id = uuid::Uuid::new_v4().to_string();
        for params in [
            json!({"id":id}),
            json!({"id":id,"allowIncompleteCapture":true,"expectedCapture":{"received":20,"total":24}}),
        ] {
            assert!(validate("objects.start", &params).is_ok());
            let serve = async {
                let (stream, _) = f.listener.accept().await.unwrap();
                let (mut stream, q) = receive(stream).await;
                assert_eq!(q["method"], "objects.start");
                assert_eq!(q["params"], params);
                let reply = json!({"v":1,"id":q["id"],"result":{"object":{"id":id}}});
                stream
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            };
            let (result, _) =
                tokio::join!(request(&f.path, "objects.start", params.clone()), serve);
            assert_eq!(result.unwrap()["object"]["id"], id);
        }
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
    #[test]
    fn refuses_renderer_photo_paths_on_correct_and_make_from_scan() {
        let err_correct = validate("objects.correct", &json!({"id": "00000000-0000-4000-8000-000000000001", "note": "hi", "photos": ["/etc/passwd"]})).unwrap_err();
        assert!(err_correct.contains("native file picker"));
        let err_seed = validate("objects.makeFromScan", &json!({"id": "00000000-0000-4000-8000-000000000001", "kind": "fit", "instructions": "case", "photos": ["/etc/passwd"]})).unwrap_err();
        assert!(err_seed.contains("native file picker"));
        assert!(validate("objects.makeFromScan", &json!({"id": "00000000-0000-4000-8000-000000000001", "kind": "fit", "instructions": "case", "deferStart": true})).is_ok());
    }
}
