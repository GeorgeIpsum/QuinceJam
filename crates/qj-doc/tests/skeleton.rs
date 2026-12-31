use loro::ToJson;
use qj_doc::{BoardDoc, SCHEMA_VERSION};
use serde_json::json;

#[test]
fn schema_version_is_zero() {
    assert_eq!(SCHEMA_VERSION, 0);
}

#[test]
fn snapshot_round_trips_through_loro() {
    let a = BoardDoc::new();
    a.loro()
        .get_map("meta")
        .insert("title", "Untitled")
        .unwrap();
    a.loro().commit();
    let bytes = a.export_snapshot();
    let b = BoardDoc::from_snapshot(&bytes).unwrap();
    assert_eq!(
        b.loro().get_deep_value().to_json_value(),
        json!({ "meta": { "title": "Untitled" } })
    );
    assert_eq!(a.loro().oplog_vv(), b.loro().oplog_vv());
}

#[test]
fn garbage_bytes_are_an_error_not_a_panic() {
    assert!(BoardDoc::from_snapshot(&[]).is_err());
    assert!(BoardDoc::from_snapshot(b"not a loro snapshot").is_err());
}
