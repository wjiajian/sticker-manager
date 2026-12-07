use super::*;
use image::{DynamicImage, GenericImageView, Rgba, RgbaImage};

#[test]
fn names_and_model_text() {
    for s in [
        "拖入的表情",
        "剪贴板图片 (2)",
        "表情",
        "IMG_12345 (12)",
        "image",
        "微信图片_2024",
        "mmexport123",
        "Screenshot 2024-12-01",
        "截屏2024",
        "屏幕截图 (2)",
        "123",
        "acbd18db4cc2f85cedef654fccc4a4d8",
        "a9151081-a437-4bac-811b-a549ddb25ca4",
        "IMG_20261207_101010",
        "IMG1234",
        "DSC_0001",
        "DSCN0001 (2)",
        "PXL_20261207_101010123",
        "VID_20261207-101010",
    ] {
        assert!(default_name(s), "{s}");
    }
    for s in [
        "",
        "img_cat",
        "image of me",
        "猫 (2)",
        "face",
        "image (猫)",
        "dsc_猫",
        "img_",
        "photo_我",
    ] {
        assert!(!default_name(s), "{s}");
    }
    let s =
        parse_suggestion("说明\n```json\n{\"text\":\"配文：“收到”\",\"name\":\"『猫』\"}\n```{}")
            .unwrap();
    assert_eq!(s.text, "收到");
    let s = parse_suggestion(
        &serde_json::json!({"text":"猫".repeat(31),"name":"名称：".to_string()+&"🙂".repeat(21)})
            .to_string(),
    )
    .unwrap();
    assert_eq!(s.text.chars().count(), 30);
    assert_eq!(s.name.chars().count(), 20);
    assert!(parse_suggestion("回答不了").is_none());
    assert!(parse_suggestion(r#"{"text":0,"name":"猫"}"#).is_none());
    assert!(parse_suggestion(r#"{"name":null}"#).is_none());
    let partial = parse_suggestion(r#"{"text":"收到","name":null}"#).unwrap();
    assert_eq!((partial.text.as_str(), partial.name.as_str()), ("收到", ""));
    assert_eq!(parse_suggestion(r#"{"name":"猫"}"#).unwrap().text, "");
}

fn library() -> (tempfile::TempDir, Library) {
    let dir = tempfile::tempdir().unwrap();
    let lib = Library::open(dir.path()).unwrap();
    lib.conn.execute_batch("INSERT INTO stickers(id,hash,ext,name,width,height,byte_size,added_at) VALUES ('a','ha','png','image',1,1,1,1),
        ('b','hb','png','手动名称',1,1,1,2),('c','hc','png','123',1,1,1,3);
        UPDATE stickers SET deleted_at=1 WHERE id='c';").unwrap();
    (dir, lib)
}
fn pick(lib: &Library, id: &str) -> Candidate {
    lib.ai_candidates(Some(&[id.into()]), true, true, false)
        .unwrap()
        .pop()
        .unwrap()
}
fn suggestion() -> Suggestion {
    Suggestion {
        text: "收到".into(),
        name: "点头小猫".into(),
    }
}

#[test]
fn conditional_writes_and_undo_follow_field_ownership() {
    let (_dir, mut lib) = library();
    let a = pick(&lib, "a");
    let prior: i64 = lib
        .conn
        .query_row("SELECT count(*) FROM sync_outbox", [], |r| r.get(0))
        .unwrap();
    let fields = lib.apply_ai(&a, &suggestion(), "batch").unwrap();
    assert!(fields.caption && fields.name);
    let after: i64 = lib
        .conn
        .query_row("SELECT count(*) FROM sync_outbox", [], |r| r.get(0))
        .unwrap();
    assert_eq!(after - prior, 2);
    let marks = lib.ai_marks("a").unwrap();
    assert!(marks.caption && marks.name);
    lib.set_sticker_name("a", "我改过").unwrap();
    lib.set_sticker_name("a", "点头小猫").unwrap();
    assert!(!lib.ai_marks("a").unwrap().name);
    assert_eq!(lib.undo_ai("batch").unwrap(), 1);
    let sticker = lib.sticker("a").unwrap();
    assert_eq!(sticker.caption, None);
    assert_eq!(sticker.name, "点头小猫");
    assert_eq!(lib.undo_ai("batch").unwrap(), 0);
    assert_eq!(lib.ai_candidates(None, true, true, false).unwrap().len(), 1);
}

#[test]
fn concurrent_changes_and_deleted_items_are_skipped() {
    let (_dir, mut lib) = library();
    let a = pick(&lib, "a");
    lib.set_sticker_name("a", "image (2)").unwrap();
    lib.set_sticker_caption("a", "手填").unwrap();
    let fields = lib.apply_ai(&a, &suggestion(), "batch").unwrap();
    assert!(!fields.caption && !fields.name);
    let b = pick(&lib, "b");
    lib.conn
        .execute("UPDATE stickers SET deleted_at=1 WHERE id='b'", [])
        .unwrap();
    assert!(!lib.apply_ai(&b, &suggestion(), "batch").unwrap().caption);
    assert_eq!(lib.undo_ai("batch").unwrap(), 0);
}

#[test]
fn terminal_empty_and_invalid_results_and_retry_budget_are_per_field() {
    let (_dir, mut lib) = library();
    let a = pick(&lib, "a");
    let only_caption = lib
        .ai_candidates(Some(&["a".into()]), false, false, false)
        .unwrap()
        .pop()
        .unwrap();
    lib.ai_failed(&only_caption, "batch", "请求过于频繁", 4)
        .unwrap();
    let retry = lib
        .ai_candidates(Some(&["a".into()]), true, false, false)
        .unwrap()
        .pop()
        .unwrap();
    assert!(retry.name_pending && !retry.caption_pending);
    assert!(pick(&lib, "a").caption_pending);
    let fields = lib
        .apply_ai(
            &a,
            &Suggestion {
                text: "".into(),
                name: "../非法".into(),
            },
            "batch",
        )
        .unwrap();
    assert!(!fields.name && !fields.caption);
    assert!(
        lib.ai_candidates(Some(&["a".into()]), true, true, false)
            .unwrap()
            .is_empty()
    );
    assert!(lib.sticker("a").unwrap().caption.is_none());
    // 用户点名时忽略已有记录，仍只处理空配文和默认名称。
    let forced = lib
        .ai_candidates(Some(&["a".into()]), true, true, true)
        .unwrap()
        .pop()
        .unwrap();
    assert!(forced.caption_pending && forced.name_pending);
    assert!(
        lib.ai_candidates(Some(&["b".into()]), true, true, true)
            .unwrap()
            .pop()
            .is_some_and(|b| b.caption_pending && !b.name_pending)
    );
}

#[test]
fn local_records_survive_projection_and_follow_the_same_image() {
    let (_dir, mut lib) = library();
    let a = pick(&lib, "a");
    lib.apply_ai(&a, &suggestion(), "batch").unwrap();
    lib.conn
        .execute_batch(
            "UPDATE sync_meta SET recording=0;
        DELETE FROM stickers;
        INSERT INTO stickers(id,hash,ext,name,caption,width,height,byte_size,added_at)
          VALUES ('new','ha','png','点头小猫','其他设备填写',1,1,1,1);
        UPDATE sync_meta SET recording=1;",
        )
        .unwrap();
    let marks = lib.ai_marks("new").unwrap();
    assert!(marks.name && !marks.caption);
    assert_eq!(lib.undo_ai("batch").unwrap(), 1);
    assert_eq!(lib.sticker("new").unwrap().name, "image");
    lib.conn
        .execute("DELETE FROM stickers WHERE id='new'", [])
        .unwrap();
    assert_eq!(
        lib.conn
            .query_row("SELECT count(*) FROM ai_fields", [], |r| r.get::<_, u32>(0))
            .unwrap(),
        0
    );
}

#[test]
fn jpeg_dimensions_transparency_and_animated_first_frame() {
    let transparent =
        DynamicImage::ImageRgba8(RgbaImage::from_pixel(1536, 768, Rgba([0, 0, 0, 0])));
    let decoded = image::load_from_memory(&jpeg(transparent).unwrap()).unwrap();
    assert_eq!(decoded.dimensions(), (768, 384));
    assert_eq!(decoded.get_pixel(4, 4).0, [255; 4]);
    let fixture =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/import/fixtures/animated.webp");
    let first = crate::read_image(&fixture).unwrap();
    let size = first.dimensions();
    let encoded = jpeg(first).unwrap();
    assert_eq!(
        image::guess_format(&encoded).unwrap(),
        image::ImageFormat::Jpeg
    );
    assert_eq!(
        image::load_from_memory(&encoded).unwrap().dimensions(),
        size
    );
}

#[test]
fn undo_skips_trash_and_can_restore_after_recovery() {
    let (_dir, mut lib) = library();
    let item = pick(&lib, "a");
    lib.apply_ai(&item, &suggestion(), "batch").unwrap();
    lib.delete_sticker("a").unwrap();
    assert_eq!(lib.undo_ai("batch").unwrap(), 0);
    lib.restore_sticker("a").unwrap();
    assert!(lib.ai_marks("a").unwrap().caption);
    assert_eq!(lib.undo_ai("batch").unwrap(), 2);
}

#[test]
fn a_second_device_receives_values_but_cannot_undo_the_local_batch() {
    use crate::sync::{Manifest, storage::MemoryStorage, synchronize};
    use std::sync::Mutex;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("image.png");
    RgbaImage::from_pixel(16, 16, Rgba([12, 34, 56, 255]))
        .save(&source)
        .unwrap();
    let mut a = Library::open(&dir.path().join("a")).unwrap();
    let id = a.import_paths(&[source]).added_ids.pop().unwrap();
    let item = pick(&a, &id);
    a.apply_ai(&item, &suggestion(), "local-batch").unwrap();
    let a = Mutex::new(a);
    let b = Mutex::new(Library::open(&dir.path().join("b")).unwrap());
    let store = MemoryStorage::default();
    let target = Manifest::create(&store).unwrap().id;
    let sync_both = || {
        for _ in 0..2 {
            synchronize(&a, &store, &target).unwrap();
            synchronize(&b, &store, &target).unwrap();
        }
    };
    sync_both();
    {
        let mut b = b.lock().unwrap();
        assert_eq!(b.sticker(&id).unwrap().name, "点头小猫");
        assert_eq!(b.sticker(&id).unwrap().caption.as_deref(), Some("收到"));
        assert!(!b.ai_marks(&id).unwrap().caption);
        assert_eq!(b.undo_ai("local-batch").unwrap(), 0);
        b.set_sticker_caption(&id, "我改过").unwrap();
    }
    sync_both();
    assert_eq!(a.lock().unwrap().undo_ai("local-batch").unwrap(), 1);
    sync_both();
    let sticker = b.lock().unwrap().sticker(&id).unwrap();
    assert_eq!(sticker.name, "image");
    assert_eq!(sticker.caption.as_deref(), Some("我改过"));
}
