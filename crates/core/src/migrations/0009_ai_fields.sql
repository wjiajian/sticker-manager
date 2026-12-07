-- 每台设备独立记录；只有 stickers 上原有的触发器写同步日志。
CREATE TABLE ai_fields (
    sticker_id TEXT NOT NULL,
    object_hash TEXT NOT NULL,
    field TEXT NOT NULL CHECK (field IN ('caption', 'name')),
    previous_value TEXT,
    written_value TEXT,
    batch TEXT NOT NULL,
    processed_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('written','empty','skipped','failed','edited','undone')),
    failures INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    PRIMARY KEY (sticker_id, field)
);
CREATE UNIQUE INDEX ai_fields_object ON ai_fields(object_hash, field);
CREATE INDEX ai_fields_batch ON ai_fields(batch);

-- 用户或同步改过的字段，即使后来又改回相同文字，也不再标为 AI 或参与撤销。
CREATE TRIGGER ai_field_edited AFTER UPDATE OF name, caption ON stickers
WHEN NEW.caption IS NOT OLD.caption OR NEW.name IS NOT OLD.name
BEGIN
    UPDATE ai_fields SET status = 'edited'
    WHERE sticker_id = NEW.id AND status = 'written'
      AND written_value IS NOT CASE field WHEN 'caption' THEN NEW.caption ELSE NEW.name END;
END;

-- 同步投影会先删再建 stickers，合并同图时也可能更换 id。
CREATE TRIGGER ai_field_reprojected AFTER INSERT ON stickers
WHEN (SELECT recording FROM sync_meta WHERE singleton=1)=0
BEGIN
    UPDATE ai_fields SET sticker_id=NEW.id,
        status=CASE WHEN status='written' AND written_value IS NOT
            CASE field WHEN 'caption' THEN NEW.caption ELSE NEW.name END THEN 'edited' ELSE status END
    WHERE object_hash=NEW.hash;
END;
CREATE TRIGGER ai_field_purged AFTER DELETE ON stickers
WHEN (SELECT recording FROM sync_meta WHERE singleton=1)=1
BEGIN
    DELETE FROM ai_fields WHERE sticker_id=OLD.id;
END;
CREATE TRIGGER ai_field_after_projection AFTER UPDATE OF recording ON sync_meta
WHEN NEW.recording=1 AND OLD.recording=0
BEGIN
    DELETE FROM ai_fields WHERE NOT EXISTS (SELECT 1 FROM stickers WHERE id=ai_fields.sticker_id);
END;
