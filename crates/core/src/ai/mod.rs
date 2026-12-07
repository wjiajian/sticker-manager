//! 本机视觉识别记录；修改表情仍经过原有的同步日志触发器。
pub mod client;

use crate::{Library, Result, sync::validate_sticker_name, time::unix_millis};
use rusqlite::{Transaction, params};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Suggestion {
    pub text: String,
    pub name: String,
}

pub fn parse_suggestion(raw: &str) -> Option<Suggestion> {
    let object = raw.match_indices('{').find_map(|(pos, _)| {
        serde_json::Deserializer::from_str(&raw[pos..])
            .into_iter::<serde_json::Value>()
            .next()?
            .ok()
    })?;
    // 模型可能漏掉一个字段或填 null；类型不对，或两个字段都没有字符串，算解析失败。
    let field = |key: &str| object.get(key).and_then(serde_json::Value::as_str);
    let wrong = |key: &str| {
        object
            .get(key)
            .is_some_and(|v| !v.is_string() && !v.is_null())
    };
    if wrong("text") || wrong("name") || (field("text").is_none() && field("name").is_none()) {
        return None;
    }
    let mut result = Suggestion {
        text: field("text").unwrap_or_default().into(),
        name: field("name").unwrap_or_default().into(),
    };
    fn clean(value: &str, labels: &[&str], limit: usize) -> String {
        let trim = |c: char| c.is_whitespace() || "\"'“”‘’「」『』".contains(c);
        let value = value.trim_matches(trim);
        let body = labels
            .iter()
            .find_map(|label| {
                value
                    .strip_prefix(label)?
                    .trim_start()
                    .strip_prefix(['：', ':'])
            })
            .unwrap_or(value);
        body.trim_matches(trim).chars().take(limit).collect()
    }
    result.text = clean(&result.text, &["配文", "文字", "text"], 30);
    result.name = clean(&result.name, &["名称", "名字", "name"], 20);
    Some(result)
}

pub fn default_name(name: &str) -> bool {
    let mut stem = name.trim();
    while let Some((prefix, suffix)) = stem.rsplit_once(" (")
        && suffix.strip_suffix(')').is_some_and(digits)
    {
        stem = prefix;
    }
    let lower = stem.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "拖入的表情" | "剪贴板图片" | "表情" | "image"
    ) || [
        "img_", "img", "dsc_", "dsc", "dscn", "pxl_", "vid_", "photo_",
    ]
    .iter()
    .any(|p| lower.strip_prefix(p).is_some_and(camera_digits))
        || ["微信图片_", "mmexport", "screenshot", "截屏", "屏幕截图"]
            .iter()
            .any(|p| lower.starts_with(p))
        || digits(stem)
        || uuid::Uuid::try_parse(stem).is_ok()
        || (stem.len() >= 16 && stem.bytes().all(|b| b.is_ascii_hexdigit()))
}
// 相机和手机的编号：数字，可用下划线或连字符分段，例如 1234、20261207_101010。
fn camera_digits(s: &str) -> bool {
    s.bytes().next().is_some_and(|b| b.is_ascii_digit())
        && s.bytes()
            .all(|b| b.is_ascii_digit() || b == b'_' || b == b'-')
}
fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

pub fn jpeg(image: image::DynamicImage) -> Result<Vec<u8>> {
    let image = if image.width().max(image.height()) > 768 {
        image.resize(768, 768, image::imageops::FilterType::Triangle)
    } else {
        image
    };
    let mut white =
        image::RgbaImage::from_pixel(image.width(), image.height(), image::Rgba([255; 4]));
    image::imageops::overlay(&mut white, &image.to_rgba8(), 0, 0);
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 85)
        .encode_image(&image::DynamicImage::ImageRgba8(white).into_rgb8())?;
    Ok(bytes)
}

#[derive(Debug)]
pub struct Candidate {
    pub id: String,
    pub name: String,
    pub caption_pending: bool,
    pub name_pending: bool,
    pub failures: u32,
}

#[derive(Clone, Copy, Default, Serialize)]
pub struct Fields {
    pub caption: bool,
    pub name: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Marks {
    pub caption: bool,
    pub name: bool,
    pub default_name: bool,
}

impl Library {
    pub fn ai_candidates(
        &self,
        ids: Option<&[String]>,
        names: bool,
        manual: bool,
        force: bool,
    ) -> Result<Vec<Candidate>> {
        let ids = ids.map(serde_json::to_string).transpose()?;
        let selection = if ids.is_some() {
            "AND s.id IN (SELECT value FROM json_each(?1))"
        } else {
            ""
        };
        let mut query = self.conn.prepare(&format!(
            "SELECT s.id,s.name,s.caption IS NULL,c.status,c.failures,n.status,n.failures
             FROM stickers s
             LEFT JOIN ai_fields c ON c.sticker_id=s.id AND c.field='caption'
             LEFT JOIN ai_fields n ON n.sticker_id=s.id AND n.field='name'
             WHERE s.deleted_at IS NULL AND (s.caption IS NULL OR ?2)
               {selection}
             ORDER BY s.added_at,s.id"
        ))?;
        let mut rows = query.query(params![ids, names])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            let name: String = row.get(1)?;
            let pending = |col| -> rusqlite::Result<(bool, u32)> {
                let status: Option<String> = row.get(col)?;
                let failures = row.get::<_, Option<u32>>(col + 1)?.unwrap_or(0);
                // force：用户点名的表情，忽略以前的处理结果，只看字段现在是否为空或仍是默认名。
                Ok((
                    force
                        || status.is_none()
                        || (status.as_deref() == Some("failed") && (manual || failures < 4)),
                    failures,
                ))
            };
            let (caption, cf) = pending(3)?;
            let (rename, nf) = pending(5)?;
            let caption_pending = row.get::<_, bool>(2)? && caption;
            let name_pending = names && rename && default_name(&name);
            if caption_pending || name_pending {
                result.push(Candidate {
                    id: row.get(0)?,
                    name,
                    caption_pending,
                    name_pending,
                    failures: (if caption_pending { cf } else { 0 }).max(if name_pending {
                        nf
                    } else {
                        0
                    }),
                });
            }
        }
        Ok(result)
    }

    pub fn ai_marks(&self, id: &str) -> Result<Marks> {
        let row = self.conn.query_row(
            "SELECT s.name, EXISTS(SELECT 1 FROM ai_fields WHERE sticker_id=s.id AND field='caption'
                 AND status='written' AND written_value=s.caption),
                 EXISTS(SELECT 1 FROM ai_fields WHERE sticker_id=s.id AND field='name'
                 AND status='written' AND written_value=s.name)
             FROM stickers s WHERE s.id=?1",
            [id], |r| Ok(Marks {
                default_name: default_name(&r.get::<_,String>(0)?), caption:r.get(1)?, name:r.get(2)?,
            }),
        )?;
        Ok(row)
    }

    pub fn apply_ai(
        &mut self,
        item: &Candidate,
        result: &Suggestion,
        batch: &str,
    ) -> Result<Fields> {
        let tx = self.conn.transaction()?;
        let mut changed = Fields::default();
        if item.caption_pending {
            if result.text.is_empty() {
                record(&tx, item, "caption", None, "empty", batch)?;
            } else {
                changed.caption = tx.execute("UPDATE stickers SET caption=?2 WHERE id=?1 AND caption IS NULL AND deleted_at IS NULL",
                    params![item.id,result.text])? > 0;
                if changed.caption {
                    record(&tx, item, "caption", Some(&result.text), "written", batch)?;
                }
            }
        }
        if item.name_pending && default_name(&item.name) {
            if result.name.is_empty()
                || validate_sticker_name(&result.name).is_err()
                || item.name == result.name
            {
                record(&tx, item, "name", None, "skipped", batch)?;
            } else {
                changed.name = tx.execute(
                    "UPDATE stickers SET name=?3 WHERE id=?1 AND name=?2 AND deleted_at IS NULL",
                    params![item.id, item.name, result.name],
                )? > 0;
                if changed.name {
                    record(&tx, item, "name", Some(&result.name), "written", batch)?;
                }
            }
        }
        tx.commit()?;
        Ok(changed)
    }

    pub fn ai_failed(
        &mut self,
        item: &Candidate,
        batch: &str,
        error: &str,
        attempts: u32,
    ) -> Result<()> {
        let tx = self.conn.transaction()?;
        for (field, pending) in [
            ("caption", item.caption_pending),
            ("name", item.name_pending),
        ] {
            if pending {
                tx.execute("INSERT INTO ai_fields(sticker_id,object_hash,field,batch,processed_at,status,failures,error)
                    SELECT id,hash,?2,?3,?4,'failed',?5,?6 FROM stickers WHERE id=?1 AND deleted_at IS NULL
                    ON CONFLICT(sticker_id,field) DO UPDATE SET batch=excluded.batch,processed_at=excluded.processed_at,
                    failures=ai_fields.failures+excluded.failures,error=excluded.error WHERE ai_fields.status='failed'",
                    params![item.id,field,batch,unix_millis()?,attempts,error])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn undo_ai(&mut self, batch: &str) -> Result<usize> {
        let tx = self.conn.transaction()?;
        let mut count = 0;
        for field in ["caption", "name"] {
            let ids = tx
                .prepare(&format!(
                    "UPDATE stickers AS s SET {field}=a.previous_value FROM ai_fields a
                 WHERE s.id=a.sticker_id AND s.deleted_at IS NULL AND a.batch=?1 AND a.field=?2
                   AND a.status='written' AND s.{field}=a.written_value RETURNING id"
                ))?
                .query_map(params![batch, field], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            count += ids.len();
            if !ids.is_empty() {
                tx.execute(
                    "UPDATE ai_fields SET status='undone' WHERE batch=?1 AND field=?2
                    AND sticker_id IN (SELECT value FROM json_each(?3))",
                    params![batch, field, serde_json::to_string(&ids)?],
                )?;
            }
        }
        tx.commit()?;
        Ok(count)
    }
}

fn record(
    tx: &Transaction<'_>,
    item: &Candidate,
    field: &str,
    value: Option<&str>,
    status: &str,
    batch: &str,
) -> Result<()> {
    let previous = (field == "name").then_some(&item.name);
    tx.execute("INSERT OR REPLACE INTO ai_fields(sticker_id,object_hash,field,previous_value,written_value,batch,processed_at,status)
        SELECT id,hash,?2,?3,?4,?5,?6,?7 FROM stickers WHERE id=?1 AND deleted_at IS NULL
          AND (CASE ?2 WHEN 'name' THEN name ELSE caption END) IS COALESCE(?4,?3)",
        params![item.id,field,previous,value,batch,unix_millis()?,status])?;
    Ok(())
}

#[cfg(test)]
mod tests;
