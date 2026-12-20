use crate::storage::Storage;
use browser_recall_replay::entities::{Entity, NoteEntity, PageEntity, PinEntity, TreeNode};
use browser_recall_replay::{generate_slug_from_url, page_retains_checkpoint, LogEntry};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const MAX_HIGHLIGHT_HISTORY_SESSIONS: usize = 4;

#[derive(Debug, Clone)]
pub struct ReadProjections {
    storage: Storage,
    highlight_history_sessions: Arc<Mutex<HighlightHistorySessions>>,
    next_highlight_history_session_id: Arc<AtomicU64>,
}

#[derive(Debug, Default)]
struct HighlightHistorySessions {
    order: VecDeque<u64>,
    items: BTreeMap<u64, Arc<Vec<HighlightHistoryCandidate>>>,
}

#[derive(Debug, Clone)]
struct HighlightHistoryCandidate {
    created_at: i64,
    note_slug: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ListDisplayProjection {
    pub slug: String,
    pub name: String,
    pub rules: Vec<RuleProjection>,
    pub pins: Vec<ListPinProjection>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ListPinProjection {
    pub pinned_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub kind: String,
    pub slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_title: Option<String>,
    pub is_note: bool,
    pub has_snapshots: bool,
    pub has_highlight_notes: bool,
    pub list_slugs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scroll_depth: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_on_page: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub likes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    pub visit_dates: Vec<i32>,
    pub timestamps: BTreeMap<String, i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PageContextProjection {
    pub page: PageProjection,
    pub notes: Vec<NoteProjection>,
    pub lists: Vec<ListMembershipProjection>,
    pub has_highlight_notes: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TimelinePageProjection {
    pub page: PageProjection,
    pub list_slugs: Vec<String>,
    pub has_highlight_notes: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HighlightHistoryProjection {
    pub created_at: i64,
    pub page: PageProjection,
    pub note: NoteProjection,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HighlightHistoryCursor {
    pub session_id: u64,
    pub offset: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HighlightHistoryPageProjection {
    pub highlights: Vec<HighlightHistoryProjection>,
    pub next_cursor: Option<HighlightHistoryCursor>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PageInfoProjection {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<PageProjection>,
    pub notes: Vec<NoteProjection>,
    pub snapshots: Vec<SnapshotProjection>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotProjection {
    pub timestamp: i64,
    pub has_md: bool,
    pub has_html: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PageProjection {
    pub slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_title: Option<String>,
    #[serde(rename = "createdAt")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(rename = "visitDates")]
    pub visit_dates: Vec<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "scrollDepth")]
    pub scroll_depth: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(rename = "timeOnPage")]
    pub time_on_page: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub likes: Option<i64>,
    pub timestamps: BTreeMap<String, i64>,
    #[serde(rename = "hasSnapshots")]
    pub has_snapshots: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct NoteProjection {
    pub slug: String,
    pub excerpt: Option<Value>,
    pub note: Option<String>,
    #[serde(rename = "cssPath")]
    pub css_path: Option<Value>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct RuleProjection {
    pub id: String,
    #[serde(rename = "type")]
    pub rule_type: String,
    pub config: BTreeMap<String, Value>,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PopupListProjection {
    pub slug: String,
    pub name: String,
    pub contains_page: bool,
    pub last_activity: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ListMembershipProjection {
    pub slug: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ListTreeProjection {
    pub tree: Vec<ListTreeNodeProjection>,
    pub order: Vec<ListOrderNodeProjection>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ListTreeNodeProjection {
    pub slug: String,
    pub name: String,
    pub children: Vec<ListTreeNodeProjection>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ListOrderNodeProjection {
    pub slug: String,
    pub children: Vec<ListOrderNodeProjection>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecycleBinEntryProjection {
    pub key: String,
    pub kind: String,
    pub slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

impl ReadProjections {
    pub fn new(storage: Storage) -> Self {
        Self {
            storage,
            highlight_history_sessions: Arc::new(Mutex::new(HighlightHistorySessions::default())),
            next_highlight_history_session_id: Arc::new(AtomicU64::new(1)),
        }
    }

    pub async fn list_display(
        &self,
        list_id: &str,
    ) -> Result<Option<ListDisplayProjection>, String> {
        let Some(list) = self
            .storage
            .load_list_coordinated(list_id)
            .await
            .map_err(|error| error.to_string())?
        else {
            return Ok(None);
        };
        if list.deleted {
            return Ok(None);
        }

        let mut pins = Vec::with_capacity(list.pins.len());
        for pin in list.pins {
            pins.push(self.resolve_pin(pin).await?);
        }
        Ok(Some(ListDisplayProjection {
            slug: list.slug,
            name: list.name,
            rules: list
                .rules
                .into_iter()
                .map(|rule| RuleProjection {
                    id: rule.id,
                    rule_type: rule.rule_type,
                    config: rule.config,
                    created_at: rule.created_at,
                })
                .collect(),
            pins,
        }))
    }

    pub async fn page_context(
        &self,
        slugs: &[String],
    ) -> Result<BTreeMap<String, PageContextProjection>, String> {
        let mut result = BTreeMap::new();
        for slug in slugs {
            // Skip uncheckpointed visit-only cached pages so Search/Timeline fall back to logs.
            let Some(page) = self
                .storage
                .load_page_coordinated(slug)
                .await
                .map_err(|error| error.to_string())?
                .filter(page_retains_checkpoint)
            else {
                continue;
            };
            let mut notes = Vec::new();
            for child_id in &page.child_ids {
                let Some(note_slug) = child_id.strip_prefix("note:") else {
                    continue;
                };
                if let Some(note) = self
                    .storage
                    .load_note_coordinated(note_slug)
                    .await
                    .map_err(|error| error.to_string())?
                    .filter(|note| !note.deleted)
                {
                    notes.push(note);
                }
            }
            let mut lists = Vec::new();
            for parent_id in &page.parent_ids {
                let Some(list_slug) = parent_id.strip_prefix("list:") else {
                    continue;
                };
                if let Some(list) = self
                    .storage
                    .load_list_coordinated(list_slug)
                    .await
                    .map_err(|error| error.to_string())?
                    .filter(|list| !list.deleted)
                {
                    lists.push(ListMembershipProjection {
                        slug: list.slug,
                        name: list.name,
                    });
                }
            }
            result.insert(
                slug.clone(),
                PageContextProjection {
                    page: project_page(page),
                    has_highlight_notes: notes.iter().any(is_live_highlight),
                    notes: notes.into_iter().map(project_note).collect(),
                    lists,
                },
            );
        }
        Ok(result)
    }

    pub async fn timeline_pages(&self) -> Result<BTreeMap<String, TimelinePageProjection>, String> {
        let pages = self
            .storage
            .load_all_pages()
            .await
            .map_err(|error| error.to_string())?;
        let lists = self
            .storage
            .load_all_lists()
            .await
            .map_err(|error| error.to_string())?;
        let mut result = BTreeMap::new();
        for (slug, page) in pages {
            let list_slugs = page
                .parent_ids
                .iter()
                .filter_map(|id| id.strip_prefix("list:"))
                .filter(|slug| lists.get(*slug).is_some_and(|list| !list.deleted))
                .map(str::to_string)
                .collect();
            let has_highlight_notes = page_has_highlight_notes(&self.storage, &page).await?;
            result.insert(
                slug,
                TimelinePageProjection {
                    page: project_page(page),
                    list_slugs,
                    has_highlight_notes,
                },
            );
        }
        Ok(result)
    }

    pub async fn highlight_history(&self) -> Result<Vec<HighlightHistoryProjection>, String> {
        let pages = self
            .storage
            .load_all_pages()
            .await
            .map_err(|error| error.to_string())?;
        let notes = self
            .storage
            .load_all_notes()
            .await
            .map_err(|error| error.to_string())?;
        let log_entries = self
            .storage
            .load_highlight_chronology_entries()
            .await
            .map_err(|error| error.to_string())?;
        let mut created_at_by_slug = BTreeMap::new();
        let mut predecessor_by_slug = BTreeMap::new();

        for entry in log_entries {
            match entry {
                LogEntry::CreateNote {
                    timestamp, path, ..
                } => {
                    let slug = note_slug_from_log_path(&path)?;
                    match created_at_by_slug.get(&slug) {
                        Some(existing) if *existing != timestamp => {
                            return Err(format!(
                                "highlight {slug} has conflicting creation timestamps {existing} and {timestamp}"
                            ));
                        }
                        _ => {
                            created_at_by_slug.insert(slug, timestamp);
                        }
                    }
                }
                LogEntry::ReplaceNote {
                    timestamp,
                    path,
                    old_path,
                    ..
                } => {
                    let old_slug = note_slug_from_log_path(&old_path)?;
                    let new_slug = note_slug_from_log_path(&path)?;
                    match predecessor_by_slug.get(&new_slug) {
                        Some(existing) if existing != &old_slug => {
                            return Err(format!(
                                "highlight replacement {new_slug} at {timestamp} has conflicting predecessors {existing} and {old_slug}"
                            ));
                        }
                        _ => {
                            predecessor_by_slug.insert(new_slug, old_slug);
                        }
                    }
                }
                _ => {}
            }
        }

        let mut highlights = Vec::new();
        for page in pages.into_values() {
            let projected_page = project_page(page.clone());
            for child_id in &page.child_ids {
                let Some(note_slug) = child_id.strip_prefix("note:") else {
                    continue;
                };
                let Some(note) = notes.get(note_slug).filter(|note| !note.deleted) else {
                    continue;
                };
                let created_at = resolve_highlight_created_at(
                    &note.slug,
                    &created_at_by_slug,
                    &predecessor_by_slug,
                )?;
                highlights.push(HighlightHistoryProjection {
                    created_at,
                    page: projected_page.clone(),
                    note: project_note(note.clone()),
                });
            }
        }
        highlights.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| left.note.slug.cmp(&right.note.slug))
        });
        Ok(highlights)
    }

    pub async fn highlight_history_page(
        &self,
        cursor: Option<&HighlightHistoryCursor>,
        limit: usize,
    ) -> Result<HighlightHistoryPageProjection, String> {
        if !(1..=500).contains(&limit) {
            return Err("highlight history page limit must be from 1 to 500".to_string());
        }

        let (session_id, mut offset, candidates) = match cursor {
            Some(cursor) => {
                if cursor.session_id == 0 || cursor.offset == 0 {
                    return Err("highlight history cursor is invalid".to_string());
                }
                let candidates = self
                    .highlight_history_sessions
                    .lock()
                    .items
                    .get(&cursor.session_id)
                    .cloned()
                    .ok_or_else(|| "highlight history cursor expired".to_string())?;
                (cursor.session_id, cursor.offset, candidates)
            }
            None => {
                let candidates = Arc::new(self.highlight_history_candidates().await?);
                let session_id = self
                    .next_highlight_history_session_id
                    .fetch_add(1, Ordering::Relaxed);
                (session_id, 0, candidates)
            }
        };

        if offset >= candidates.len() && !candidates.is_empty() {
            return Err("highlight history cursor offset is out of range".to_string());
        }
        let mut page = Vec::with_capacity(limit);
        while offset < candidates.len() && page.len() < limit {
            let candidate = &candidates[offset];
            offset += 1;
            if let Some(highlight) = self.project_highlight_candidate(candidate).await? {
                page.push(highlight);
            }
        }
        let next_cursor =
            (offset < candidates.len()).then_some(HighlightHistoryCursor { session_id, offset });

        let mut sessions = self.highlight_history_sessions.lock();
        if next_cursor.is_some() && cursor.is_none() {
            while sessions.items.len() >= MAX_HIGHLIGHT_HISTORY_SESSIONS {
                let Some(expired_session_id) = sessions.order.pop_front() else {
                    break;
                };
                sessions.items.remove(&expired_session_id);
            }
            sessions.order.push_back(session_id);
            sessions.items.insert(session_id, candidates);
        } else if next_cursor.is_none() && cursor.is_some() {
            sessions.items.remove(&session_id);
            sessions.order.retain(|candidate| *candidate != session_id);
        }

        Ok(HighlightHistoryPageProjection {
            highlights: page,
            next_cursor,
        })
    }

    async fn highlight_history_candidates(&self) -> Result<Vec<HighlightHistoryCandidate>, String> {
        let log_entries = self
            .storage
            .load_highlight_chronology_entries()
            .await
            .map_err(|error| error.to_string())?;
        let mut created_at_by_slug = BTreeMap::new();
        let mut predecessor_by_slug = BTreeMap::new();
        let mut slugs_with_successors = BTreeSet::new();
        let mut known_slugs = BTreeSet::new();

        for entry in log_entries {
            match entry {
                LogEntry::CreateNote {
                    timestamp, path, ..
                } => {
                    let slug = note_slug_from_log_path(&path)?;
                    match created_at_by_slug.get(&slug) {
                        Some(existing) if *existing != timestamp => {
                            return Err(format!(
                                "highlight {slug} has conflicting creation timestamps {existing} and {timestamp}"
                            ));
                        }
                        _ => {
                            created_at_by_slug.insert(slug.clone(), timestamp);
                        }
                    }
                    known_slugs.insert(slug);
                }
                LogEntry::ReplaceNote {
                    timestamp,
                    path,
                    old_path,
                    ..
                } => {
                    let old_slug = note_slug_from_log_path(&old_path)?;
                    let new_slug = note_slug_from_log_path(&path)?;
                    match predecessor_by_slug.get(&new_slug) {
                        Some(existing) if existing != &old_slug => {
                            return Err(format!(
                                "highlight replacement {new_slug} at {timestamp} has conflicting predecessors {existing} and {old_slug}"
                            ));
                        }
                        _ => {
                            predecessor_by_slug.insert(new_slug.clone(), old_slug.clone());
                        }
                    }
                    slugs_with_successors.insert(old_slug.clone());
                    known_slugs.insert(old_slug);
                    known_slugs.insert(new_slug);
                }
                _ => {}
            }
        }

        let mut candidates = known_slugs
            .into_iter()
            .filter(|slug| !slugs_with_successors.contains(slug))
            .map(|note_slug| {
                Ok(HighlightHistoryCandidate {
                    created_at: resolve_highlight_created_at(
                        &note_slug,
                        &created_at_by_slug,
                        &predecessor_by_slug,
                    )?,
                    note_slug,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        candidates.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| left.note_slug.cmp(&right.note_slug))
        });
        Ok(candidates)
    }

    async fn project_highlight_candidate(
        &self,
        candidate: &HighlightHistoryCandidate,
    ) -> Result<Option<HighlightHistoryProjection>, String> {
        let mut note_slug = candidate.note_slug.clone();
        let mut replacement_chain = BTreeSet::new();
        let note = loop {
            if !replacement_chain.insert(note_slug.clone()) {
                return Err(format!(
                    "highlight replacement chain contains a cycle at {note_slug}"
                ));
            }
            let Some(note) = self
                .storage
                .load_note_coordinated(&note_slug)
                .await
                .map_err(|error| format!("invalid note checkpoint {note_slug}: {error}"))?
            else {
                return Ok(None);
            };
            if !note.deleted {
                break note;
            }
            let Some(replaced_by) = note.replaced_by.clone() else {
                return Ok(None);
            };
            note_slug = replaced_by;
        };
        let url = note
            .url
            .as_deref()
            .ok_or_else(|| format!("live highlight {} has no page URL", note.slug))?;
        let page_slug = generate_slug_from_url(url).map_err(|error| error.to_string())?;
        let Some(page) = self
            .storage
            .load_page_coordinated(&page_slug)
            .await
            .map_err(|error| error.to_string())?
        else {
            return Ok(None);
        };
        if !page
            .child_ids
            .iter()
            .any(|child_id| child_id == &format!("note:{}", note.slug))
        {
            return Ok(None);
        }
        Ok(Some(HighlightHistoryProjection {
            created_at: candidate.created_at,
            page: project_page(page),
            note: project_note(note),
        }))
    }

    pub async fn page_info(&self, slug: &str) -> Result<PageInfoProjection, String> {
        let page = self
            .storage
            .load_page_coordinated(slug)
            .await
            .map_err(|error| error.to_string())?;
        let mut notes = Vec::new();
        let mut snapshots = Vec::new();
        if let Some(page) = &page {
            for child_id in &page.child_ids {
                if child_id.strip_prefix("page:").is_some() {
                    continue;
                }
                if let Some(note_slug) = child_id.strip_prefix("note:") {
                    let note = self
                        .storage
                        .load_note_coordinated(note_slug)
                        .await
                        .map_err(|error| error.to_string())?
                        .ok_or_else(|| {
                            format!("page {slug} references missing note {note_slug}")
                        })?;
                    if note.deleted {
                        return Err(format!("page {slug} references deleted note {note_slug}"));
                    }
                    notes.push(note);
                    continue;
                }
                let stem = child_id.strip_prefix("snapshot:").ok_or_else(|| {
                    format!("page {slug} has unsupported child reference {child_id}")
                })?;
                let (page_slug, timestamp) = split_snapshot_stem(stem)?;
                let html_path = self.storage.snapshot_html_file_path(page_slug, timestamp);
                let has_md = html_path.with_extension("md").exists();
                let has_html = html_path.exists();
                if !has_md && !has_html {
                    return Err(format!(
                        "page {slug} references missing snapshot {child_id}"
                    ));
                }
                snapshots.push(SnapshotProjection {
                    timestamp,
                    has_md,
                    has_html,
                });
            }
        }
        snapshots.sort_by_key(|snapshot| std::cmp::Reverse(snapshot.timestamp));
        Ok(PageInfoProjection {
            page: page.map(project_page),
            notes: notes.into_iter().map(project_note).collect(),
            snapshots,
        })
    }

    pub async fn popup_lists(&self, page_slug: &str) -> Result<Vec<PopupListProjection>, String> {
        let tree = self.list_tree().await?;
        let mut ids = Vec::new();
        collect_projected_list_ids(&tree.order, &mut ids);
        let mut lists = Vec::new();
        for list_id in ids {
            let list = self
                .storage
                .load_list_coordinated(&list_id)
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("list order references missing list {list_id}"))?;
            if list.deleted {
                return Err(format!("list order references deleted list {list_id}"));
            }
            let mut contains_page = false;
            let mut last_activity = 0;
            for pin in list.pins {
                let (kind, slug) = parse_pin_target(&pin.id)?;
                contains_page |= kind == "page" && slug == page_slug;
                last_activity = last_activity.max(pin.pinned_at);
            }
            lists.push(PopupListProjection {
                slug: list.slug,
                name: list.name,
                contains_page,
                last_activity,
            });
        }
        Ok(lists)
    }

    pub async fn list_tree(&self) -> Result<ListTreeProjection, String> {
        let Some(order) = self
            .storage
            .load_list_order_coordinated()
            .await
            .map_err(|error| error.to_string())?
        else {
            return Ok(ListTreeProjection {
                tree: Vec::new(),
                order: Vec::new(),
            });
        };
        let mut list_ids = Vec::new();
        collect_list_ids(&order.tree, &mut list_ids)?;
        let mut visible = BTreeMap::new();
        for list_id in list_ids {
            let list = self
                .storage
                .load_list_coordinated(&list_id)
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("list order references missing list {list_id}"))?;
            if list.deleted {
                return Err(format!("list order references deleted list {list_id}"));
            }
            visible.insert(list_id, list.name);
        }
        Ok(ListTreeProjection {
            tree: project_list_tree(&order.tree, &visible)?,
            order: project_list_order(&order.tree, &visible)?,
        })
    }

    pub async fn recycle_bin(&self) -> Result<Vec<RecycleBinEntryProjection>, String> {
        let orphaned = match self
            .storage
            .load_entity_coordinated("manifest:orphaned")
            .await
            .map_err(|error| error.to_string())?
        {
            Some(Entity::Orphaned(orphaned)) => orphaned,
            Some(_) => return Err("orphaned manifest has unexpected entity type".to_string()),
            None => return Ok(Vec::new()),
        };
        let mut result = Vec::new();
        for entry in orphaned.entries {
            if let Some(slug) = entry.key.strip_prefix("note:") {
                let slug = slug.to_string();
                let Some(note) = self
                    .storage
                    .load_note_coordinated(&slug)
                    .await
                    .map_err(|error| error.to_string())?
                else {
                    return Err(format!("orphaned manifest references missing note {slug}"));
                };
                if !note.deleted {
                    return Err(format!(
                        "orphaned manifest references non-deleted note {slug}"
                    ));
                }
                if note.deletion_reason.as_deref() == Some("replaced") || note.replaced_by.is_some()
                {
                    continue;
                }
                result.push(RecycleBinEntryProjection {
                    key: entry.key,
                    kind: "note".to_string(),
                    slug,
                    timestamp: note.deleted_ts,
                    url: note.url,
                    title: excerpt_title(note.excerpt.as_ref()).or(note.note),
                });
                continue;
            }
            if let Some(slug) = entry.key.strip_prefix("list:") {
                let slug = slug.to_string();
                let Some(list) = self
                    .storage
                    .load_list_coordinated(&slug)
                    .await
                    .map_err(|error| error.to_string())?
                else {
                    return Err(format!("orphaned manifest references missing list {slug}"));
                };
                if !list.deleted {
                    return Err(format!(
                        "orphaned manifest references non-deleted list {slug}"
                    ));
                }
                result.push(RecycleBinEntryProjection {
                    key: entry.key,
                    kind: "list".to_string(),
                    slug,
                    timestamp: list.deleted_ts,
                    url: entry.url,
                    title: Some(list.name),
                });
                continue;
            }
            if let Some(stem) = entry.key.strip_prefix("snapshot:") {
                let stem = stem.to_string();
                let (page_slug, timestamp) = split_snapshot_stem(&stem)?;
                let html_path = self.storage.snapshot_html_file_path(page_slug, timestamp);
                if !html_path.exists() && !html_path.with_extension("md").exists() {
                    return Err(format!(
                        "orphaned manifest references missing snapshot {stem}"
                    ));
                }
                let title = self
                    .storage
                    .load_page_coordinated(page_slug)
                    .await
                    .map_err(|error| error.to_string())?
                    .and_then(|page| page.user_title.or(page.title));
                result.push(RecycleBinEntryProjection {
                    key: entry.key,
                    kind: "snapshot".to_string(),
                    slug: page_slug.to_string(),
                    timestamp: Some(timestamp),
                    url: entry.url,
                    title,
                });
                continue;
            }
            return Err(format!(
                "orphaned manifest contains unsupported key {}",
                entry.key
            ));
        }
        Ok(result)
    }

    pub async fn settings(&self) -> Result<Option<BTreeMap<String, Value>>, String> {
        match self
            .storage
            .load_entity_coordinated("manifest:settings")
            .await
            .map_err(|error| error.to_string())?
        {
            Some(Entity::Settings(settings)) => {
                crate::settings::validate_complete(&settings.values)?;
                Ok(Some(settings.values))
            }
            Some(_) => Err("settings manifest has unexpected entity type".to_string()),
            None => Ok(None),
        }
    }

    async fn resolve_pin(&self, pin: PinEntity) -> Result<ListPinProjection, String> {
        let (pin_kind, pin_slug) = parse_pin_target(&pin.id)?;
        let pin_kind = pin_kind.to_string();
        let pin_slug = pin_slug.to_string();
        if pin_kind == "page" {
            let page = self
                .storage
                .load_page_coordinated(&pin_slug)
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("list pin references missing page {pin_slug}"))?;
            let has_snapshots = page.child_ids.iter().any(|id| id.starts_with("snapshot:"));
            let has_highlight_notes = page_has_highlight_notes(&self.storage, &page).await?;
            let mut list_slugs = Vec::new();
            for parent_id in &page.parent_ids {
                if let Some(list_slug) = parent_id.strip_prefix("list:") {
                    list_slugs.push(list_slug.to_string());
                } else if !parent_id.starts_with("page:") {
                    return Err(format!(
                        "page {pin_slug} has unsupported parent reference {parent_id}"
                    ));
                }
            }
            return Ok(ListPinProjection {
                pinned_at: pin.pinned_at,
                source: pin.source,
                kind: "page".to_string(),
                slug: page.slug,
                url: Some(
                    page.url
                        .ok_or_else(|| format!("pinned page {pin_slug} is missing its URL"))?,
                ),
                title: page.title,
                user_title: page.user_title,
                is_note: false,
                has_snapshots,
                has_highlight_notes,
                list_slugs,
                excerpt: None,
                note: None,
                scroll_depth: page.scroll_depth,
                time_on_page: page.time_on_page,
                likes: page.likes,
                created_at: page.created_at,
                visit_dates: page.visit_dates,
                timestamps: page.timestamps.into_iter().collect(),
            });
        } else if pin_kind == "note" {
            let note = self
                .storage
                .load_note_coordinated(&pin_slug)
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("list pin references missing note {pin_slug}"))?;
            if note.deleted {
                return Err(format!("list pin references deleted note {pin_slug}"));
            }
            return Ok(ListPinProjection {
                pinned_at: pin.pinned_at,
                source: pin.source,
                kind: "note".to_string(),
                slug: note.slug,
                url: note.url,
                title: excerpt_title(note.excerpt.as_ref()),
                user_title: None,
                is_note: true,
                has_snapshots: false,
                has_highlight_notes: false,
                list_slugs: Vec::new(),
                excerpt: note.excerpt,
                note: note.note,
                scroll_depth: None,
                time_on_page: None,
                likes: None,
                created_at: None,
                visit_dates: Vec::new(),
                timestamps: BTreeMap::new(),
            });
        }
        Err(format!("pin id '{}' has unsupported entity kind", pin.id))
    }
}

fn parse_pin_target(id: &str) -> Result<(&str, &str), String> {
    let Some((kind, slug)) = id.split_once(':') else {
        return Err(format!("pin id '{id}' is missing its entity kind"));
    };
    if slug.is_empty() {
        return Err(format!("pin id '{id}' is missing its entity slug"));
    }
    if !matches!(kind, "page" | "note") {
        return Err(format!(
            "pin id '{id}' has unsupported entity kind '{kind}'"
        ));
    }
    Ok((kind, slug))
}

fn collect_list_ids(nodes: &[TreeNode], out: &mut Vec<String>) -> Result<(), String> {
    for node in nodes {
        let slug = node
            .id
            .strip_prefix("list:")
            .ok_or_else(|| format!("list order contains invalid entity reference {}", node.id))?;
        if slug.is_empty() {
            return Err("list order contains an empty list slug".to_string());
        }
        out.push(slug.to_string());
        collect_list_ids(&node.children, out)?;
    }
    Ok(())
}

fn collect_projected_list_ids(nodes: &[ListOrderNodeProjection], out: &mut Vec<String>) {
    for node in nodes {
        out.push(node.slug.clone());
        collect_projected_list_ids(&node.children, out);
    }
}

fn project_list_tree(
    nodes: &[TreeNode],
    visible: &BTreeMap<String, String>,
) -> Result<Vec<ListTreeNodeProjection>, String> {
    nodes
        .iter()
        .map(|node| {
            let slug = node.id.strip_prefix("list:").ok_or_else(|| {
                format!("list order contains invalid entity reference {}", node.id)
            })?;
            let name = visible
                .get(slug)
                .ok_or_else(|| format!("list order projection is missing visible list {slug}"))?;
            Ok(ListTreeNodeProjection {
                slug: slug.to_string(),
                name: name.clone(),
                children: project_list_tree(&node.children, visible)?,
            })
        })
        .collect()
}

fn project_list_order(
    nodes: &[TreeNode],
    visible: &BTreeMap<String, String>,
) -> Result<Vec<ListOrderNodeProjection>, String> {
    nodes
        .iter()
        .map(|node| {
            let slug = node.id.strip_prefix("list:").ok_or_else(|| {
                format!("list order contains invalid entity reference {}", node.id)
            })?;
            visible
                .get(slug)
                .ok_or_else(|| format!("list order projection is missing visible list {slug}"))?;
            Ok(ListOrderNodeProjection {
                slug: slug.to_string(),
                children: project_list_order(&node.children, visible)?,
            })
        })
        .collect()
}

fn split_snapshot_stem(stem: &str) -> Result<(&str, i64), String> {
    let index = stem
        .rfind('-')
        .ok_or_else(|| format!("snapshot reference has no timestamp: {stem}"))?;
    let page_slug = &stem[..index];
    if page_slug.is_empty() {
        return Err(format!("snapshot reference has an empty page slug: {stem}"));
    }
    let timestamp = stem[index + 1..]
        .parse::<i64>()
        .map_err(|_| format!("snapshot reference has an invalid timestamp: {stem}"))?;
    Ok((page_slug, timestamp))
}

fn excerpt_title(excerpt: Option<&Value>) -> Option<String> {
    let parts = excerpt?.as_array()?;
    let title = parts
        .iter()
        .filter_map(Value::as_str)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    (!title.is_empty()).then_some(title)
}

fn note_slug_from_log_path(path: &str) -> Result<String, String> {
    const PREFIX: &str = "objects/notes/";
    const SUFFIX: &str = ".json";
    let slug = path
        .strip_prefix(PREFIX)
        .and_then(|value| value.strip_suffix(SUFFIX))
        .filter(|value| !value.is_empty() && !value.contains('/'))
        .ok_or_else(|| format!("invalid highlight note path {path}"))?;
    Ok(slug.to_string())
}

fn resolve_highlight_created_at(
    slug: &str,
    created_at_by_slug: &BTreeMap<String, i64>,
    predecessor_by_slug: &BTreeMap<String, String>,
) -> Result<i64, String> {
    let mut current = slug;
    let mut visited = BTreeSet::new();
    let mut resolved = None;

    loop {
        if !visited.insert(current.to_string()) {
            return Err(format!(
                "highlight replacement chain for {slug} contains a cycle at {current}"
            ));
        }
        if let Some(created_at) = created_at_by_slug.get(current).copied() {
            match resolved {
                Some(existing) if existing != created_at => {
                    return Err(format!(
                        "highlight {slug} has conflicting creation timestamps {existing} and {created_at}"
                    ));
                }
                _ => resolved = Some(created_at),
            }
        }
        let Some(predecessor) = predecessor_by_slug.get(current) else {
            break;
        };
        current = predecessor;
    }

    resolved.ok_or_else(|| {
        format!("live highlight {slug} has no creation event in the authoritative logs")
    })
}

pub(crate) fn visit_changes_popup(before: Option<&PageEntity>, after: &PageEntity) -> bool {
    // The popup displays the earliest visit date. Later dates and raw
    // timestamps still matter to Timeline's history notification.
    before.is_none_or(|before| {
        before.url != after.url
            || before.title != after.title
            || before.visit_dates.iter().min() != after.visit_dates.iter().min()
    })
}

fn project_page(page: PageEntity) -> PageProjection {
    let has_snapshots = page.child_ids.iter().any(|id| id.starts_with("snapshot:"));
    PageProjection {
        slug: page.slug,
        url: page.url,
        title: page.title,
        user_title: page.user_title,
        created_at: page.created_at,
        visit_dates: page.visit_dates,
        scroll_depth: page.scroll_depth,
        time_on_page: page.time_on_page,
        likes: page.likes,
        timestamps: page.timestamps.into_iter().collect(),
        has_snapshots,
    }
}

fn project_note(note: NoteEntity) -> NoteProjection {
    NoteProjection {
        slug: note.slug,
        excerpt: note.excerpt,
        note: note.note,
        css_path: note.css_path,
        url: note.url,
    }
}

async fn page_has_highlight_notes(storage: &Storage, page: &PageEntity) -> Result<bool, String> {
    // Read every referenced note so a highlight cannot hide a later read error.
    let mut has_highlight = false;
    for child_id in &page.child_ids {
        let Some(note_slug) = child_id.strip_prefix("note:") else {
            continue;
        };
        has_highlight |= storage
            .load_note_coordinated(note_slug)
            .await
            .map_err(|error| format!("could not load note {note_slug}: {error}"))?
            .as_ref()
            .is_some_and(is_live_highlight);
    }
    Ok(has_highlight)
}

fn is_live_highlight(note: &NoteEntity) -> bool {
    !note.deleted && note.excerpt.is_some()
}
