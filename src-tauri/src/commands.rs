//! 暴露给界面的命令，负责系统操作、参数转换及仓库加锁。
//!
//! 命令都写成 `async`，文件读写、解码和数据库操作交给阻塞线程池。

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Serialize, Serializer};
use sticker_core::{
    Category, CategorySummary, ImportReport, Library, LibraryOverview, LibraryView, Sticker,
    StickerCursor, StickerPage, StickerPageFilter,
};
use tauri::{AppHandle, Emitter, Manager};

use crate::{clipboard, drag_icon::DragIconCache, export::ExportDirectory};

/// 交给界面的错误，序列化成一句可以直接显示的话。
#[derive(Debug, thiserror::Error)]
pub enum CommandError {
    #[error(transparent)]
    Core(#[from] sticker_core::Error),
    #[error("无法准备表情文件：{0}")]
    Export(#[from] std::io::Error),
    #[error("复制失败：{0}")]
    Clipboard(String),
    #[error("无法显示表情文件：{0}")]
    Reveal(#[from] tauri_plugin_opener::Error),
    #[error("操作已完成，但使用记录未保存：{0}")]
    Usage(sticker_core::Error),
    #[error("仓库暂时无法访问，请重新启动应用")]
    Unavailable,
    #[error("仓库操作未完成：{0}")]
    Task(#[from] tauri::Error),
}

impl Serialize for CommandError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

type CommandResult<T> = Result<T, CommandError>;

async fn with_library<T: Send + 'static>(
    app: AppHandle,
    operation: impl FnOnce(&mut Library) -> CommandResult<T> + Send + 'static,
) -> CommandResult<T> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<Library>>();
        let mut library = state.lock().map_err(|_| CommandError::Unavailable)?;
        let before = library.local_revision()?;
        let result = operation(&mut library);
        let changed = library.local_revision()? != before;
        drop(library);
        if changed {
            crate::sync::local_changed(&app);
            notify_library_changed(&app);
        }
        result
    })
    .await?
}

#[tauri::command]
pub async fn library_overview(app: AppHandle) -> CommandResult<LibraryOverview> {
    with_library(app, |library| Ok(library.overview()?)).await
}

#[tauri::command]
pub async fn list_stickers(app: AppHandle, view: LibraryView) -> CommandResult<Vec<Sticker>> {
    with_library(app, move |library| Ok(library.list_stickers(view)?)).await
}

#[tauri::command]
pub async fn list_stickers_page(
    app: AppHandle,
    filter: StickerPageFilter,
    after: Option<StickerCursor>,
    limit: u32,
) -> CommandResult<StickerPage> {
    with_library(app, move |library| {
        Ok(library.list_stickers_page(&filter, after.as_ref(), limit)?)
    })
    .await
}

#[tauri::command]
pub async fn search_stickers(app: AppHandle, query: String) -> CommandResult<Vec<Sticker>> {
    with_library(app, move |library| Ok(library.search_stickers(&query)?)).await
}

#[tauri::command]
pub async fn sticker(app: AppHandle, id: String) -> CommandResult<Option<Sticker>> {
    with_library(app, move |library| match library.sticker(&id) {
        Ok(sticker) => Ok(Some(sticker)),
        // 自动清理后，界面可以清空选中；其他读取错误仍正常报告。
        Err(sticker_core::Error::StickerUnavailable) => Ok(None),
        Err(error) => Err(error.into()),
    })
    .await
}

#[tauri::command]
pub async fn delete_sticker(app: AppHandle, id: String) -> CommandResult<()> {
    with_library(app, move |library| Ok(library.delete_sticker(&id)?)).await
}

#[tauri::command]
pub async fn restore_sticker(app: AppHandle, id: String) -> CommandResult<()> {
    with_library(app, move |library| Ok(library.restore_sticker(&id)?)).await
}

#[tauri::command]
pub async fn delete_stickers(app: AppHandle, ids: Vec<String>) -> CommandResult<Vec<String>> {
    with_library(app, move |library| Ok(library.delete_stickers(&ids)?)).await
}

#[tauri::command]
pub async fn restore_stickers(app: AppHandle, ids: Vec<String>) -> CommandResult<Vec<String>> {
    with_library(app, move |library| Ok(library.restore_stickers(&ids)?)).await
}

#[tauri::command]
pub async fn purge_sticker(app: AppHandle, id: String) -> CommandResult<()> {
    with_library(app, move |library| Ok(library.purge_sticker(&id)?)).await
}

#[tauri::command]
pub async fn purge_deleted_stickers(app: AppHandle, ids: Vec<String>) -> CommandResult<usize> {
    with_library(
        app,
        move |library| Ok(library.purge_deleted_stickers(&ids)?),
    )
    .await
}

#[tauri::command]
pub async fn categories(app: AppHandle) -> CommandResult<Vec<CategorySummary>> {
    with_library(app, |library| Ok(library.categories()?)).await
}

#[tauri::command]
pub async fn create_category(
    app: AppHandle,
    name: String,
    color: Option<String>,
) -> CommandResult<Category> {
    with_library(app, move |library| {
        Ok(library.create_category(&name, color.as_deref())?)
    })
    .await
}

#[tauri::command]
pub async fn rename_category(app: AppHandle, id: String, name: String) -> CommandResult<()> {
    with_library(app, move |library| Ok(library.rename_category(&id, &name)?)).await
}

#[tauri::command]
pub async fn set_category_color(app: AppHandle, id: String, color: String) -> CommandResult<()> {
    with_library(app, move |library| {
        Ok(library.set_category_color(&id, &color)?)
    })
    .await
}

#[tauri::command]
pub async fn move_category(
    app: AppHandle,
    id: String,
    before: Option<String>,
) -> CommandResult<()> {
    with_library(app, move |library| {
        Ok(library.move_category(&id, before.as_deref())?)
    })
    .await
}

#[tauri::command]
pub async fn delete_category(app: AppHandle, id: String) -> CommandResult<()> {
    with_library(app, move |library| Ok(library.delete_category(&id)?)).await
}

#[tauri::command]
pub async fn set_sticker_category(
    app: AppHandle,
    sticker_id: String,
    category_id: Option<String>,
) -> CommandResult<()> {
    with_library(app, move |library| {
        Ok(library.set_sticker_category(&sticker_id, category_id.as_deref())?)
    })
    .await
}

#[tauri::command]
pub async fn set_sticker_name(app: AppHandle, id: String, name: String) -> CommandResult<()> {
    with_library(
        app,
        move |library| Ok(library.set_sticker_name(&id, &name)?),
    )
    .await
}

#[tauri::command]
pub async fn set_sticker_caption(app: AppHandle, id: String, caption: String) -> CommandResult<()> {
    with_library(app, move |library| {
        Ok(library.set_sticker_caption(&id, &caption)?)
    })
    .await
}

#[tauri::command]
pub async fn import_stickers(
    app: AppHandle,
    window: tauri::WebviewWindow,
    paths: Vec<PathBuf>,
    target: Option<sticker_core::ImportTarget>,
) -> Result<ImportReport, String> {
    let ball = window.label() == "ball";
    // 悬浮球导入始终按默认规则进入未分类，不接受目标分类。
    let target = if ball {
        sticker_core::ImportTarget::Default
    } else {
        target.unwrap_or_default()
    };
    crate::imports::run(app, paths, ball, target).await
}
#[tauri::command]
pub fn resolve_external_drop(app: AppHandle, id: u64, target: Option<sticker_core::ImportTarget>) {
    app.state::<crate::staging::ExternalDropTargets>()
        .resolve(id, target);
}
#[tauri::command]
pub fn import_status(app: AppHandle) -> crate::imports::ImportStatus {
    crate::imports::status(&app)
}
#[tauri::command]
pub fn cancel_import(app: AppHandle) {
    crate::imports::cancel(&app);
}
#[tauri::command]
pub async fn set_stickers_category(
    app: AppHandle,
    ids: Vec<String>,
    category_id: Option<String>,
) -> CommandResult<usize> {
    with_library(app, move |library| {
        Ok(library.set_stickers_category(&ids, category_id.as_deref())?)
    })
    .await
}
#[tauri::command]
pub async fn create_category_and_set_stickers(
    app: AppHandle,
    ids: Vec<String>,
    name: String,
) -> CommandResult<(Category, usize)> {
    with_library(app, move |library| {
        Ok(library.create_category_and_set_stickers(&ids, &name)?)
    })
    .await
}

#[tauri::command]
pub async fn copy_sticker(app: AppHandle, id: String, file_only: bool) -> CommandResult<()> {
    // 仓库锁只持有到导出副本为止：之后原文件即使被彻底删除，副本也已经复制好。
    // 解码和写剪贴板不占锁，同步和其他命令不用等。
    let handle = app.clone();
    let sticker_id = id.clone();
    let path = with_library(app.clone(), move |library| {
        let sticker = library.sticker_for_use(&sticker_id)?;
        Ok(handle.state::<ExportDirectory>().prepare(&sticker)?)
    })
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        // macOS 统一复制原文件，无需解码或取动图首帧；Windows 保持原有策略。
        let image = if cfg!(target_os = "macos") || file_only {
            None
        } else {
            Some(sticker_core::read_image(&path)?)
        };
        clipboard::write(&path, image.as_ref())
            .map_err(|error| CommandError::Clipboard(error.to_string()))
    })
    .await??;
    // 写剪贴板成功后才记使用次数。
    with_library(app, move |library| {
        usage_after_copy(library.record_usage(&id))
    })
    .await
}

/// 复制已经完成；这期间表情被删除或彻底删除时不再记使用次数，也不把复制算作失败。
fn usage_after_copy(result: sticker_core::Result<()>) -> CommandResult<()> {
    match result {
        Err(sticker_core::Error::StickerUnavailable) => Ok(()),
        result => result.map_err(CommandError::Usage),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedDrag {
    path: PathBuf,
    icon_path: PathBuf,
}

#[tauri::command]
pub async fn prepare_sticker_drag(
    app: AppHandle,
    id: String,
    scale: f64,
) -> CommandResult<PreparedDrag> {
    let handle = app.clone();
    let (path, thumbnail) = with_library(app.clone(), move |library| {
        let sticker = library.sticker_for_use(&id)?;
        Ok((
            handle.state::<ExportDirectory>().prepare(&sticker)?,
            sticker.thumbnail_path,
        ))
    })
    .await?;
    let icon_path = tauri::async_runtime::spawn_blocking(move || {
        app.state::<DragIconCache>().icon_for(&thumbnail, scale)
    })
    .await?;
    Ok(PreparedDrag { path, icon_path })
}

#[tauri::command]
pub async fn start_sticker_drag(
    app: AppHandle,
    path: PathBuf,
    icon_path: PathBuf,
) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        let host = app
            .try_state::<crate::windows_drag::DragHost>()
            .ok_or_else(|| "Windows 拖拽宿主未初始化".to_string())?;
        host.start_drag(path, icon_path).await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, path, icon_path);
        Err("当前平台不支持 Windows 原生拖拽命令".into())
    }
}

#[tauri::command]
pub async fn record_sticker_usage(app: AppHandle, id: String) -> CommandResult<()> {
    with_library(app, move |library| {
        library.record_usage(&id).map_err(CommandError::Usage)
    })
    .await
}

pub(crate) fn notify_library_changed(app: &AppHandle) {
    if let Err(error) = app.emit("library-changed", ()) {
        eprintln!("通知仓库更新失败：{error}");
    }
}

#[tauri::command]
pub async fn toggle_sticker_favorite(app: AppHandle, id: String) -> CommandResult<bool> {
    with_library(app, move |library| Ok(library.toggle_favorite(&id)?)).await
}

#[tauri::command]
pub async fn set_stickers_favorite(
    app: AppHandle,
    ids: Vec<String>,
    favorite: bool,
) -> CommandResult<usize> {
    with_library(app, move |library| {
        Ok(library.set_stickers_favorite(&ids, favorite)?)
    })
    .await
}

#[tauri::command]
pub async fn reveal_sticker(app: AppHandle, id: String) -> CommandResult<()> {
    let handle = app.clone();
    with_library(app, move |library| {
        let sticker = library.sticker_for_use(&id)?;
        // 显示按表情名命名的副本：仓库里的原文件按哈希命名，用户改名或删掉会损坏仓库。
        let path = handle.state::<ExportDirectory>().prepare(&sticker)?;
        tauri_plugin_opener::reveal_item_in_dir(path)?;
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copy_succeeds_when_sticker_disappears_before_usage_is_recorded() {
        assert!(usage_after_copy(Ok(())).is_ok());
        assert!(usage_after_copy(Err(sticker_core::Error::StickerUnavailable)).is_ok());
        assert!(matches!(
            usage_after_copy(Err(sticker_core::Error::CategoryUnavailable)),
            Err(CommandError::Usage(
                sticker_core::Error::CategoryUnavailable
            ))
        ));
    }
}
