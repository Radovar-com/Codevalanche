// Client deadlines name the existing transport policies. There is no native
// operation deadline. An exceeded client wait is not a native cancellation.
pub(crate) const PATH_MIN: usize = 1;
pub(crate) const PATH_MAX: usize = 2048;
pub(crate) const PREVIEW_HEX: usize = 64;
pub(crate) const SYNC_MAX: usize = 160;
pub(crate) const ID_QUERY: usize = 512;
pub(crate) const FLAG_QUERY: usize = 8;
pub(crate) const DAYS_DIGITS: usize = 6;
pub(crate) const ARCHIVE_ID: usize = 128;
pub(crate) const CHAT_UTF16: usize = 96;
pub(crate) const CHAT_BATCH: usize = 25_000;
pub(crate) const CONVERSATIONS_VIEW: &str = "conversations";
pub(crate) const SOURCES: [&str; 4] = ["claude-code", "codex", "cursor", "zcode"];

operation!(ImportSources, "GET", ImportSources, SourceList | Preview as preview | Candidates as candidates,
    "read", {"query":{"apps?":"string"},"views":["settings","zcode","t3-code",CONVERSATIONS_VIEW]},
    [405,413,500], {});
operation!(ImportStatus, "GET", ImportStatus, Status,
    "read", {"query":{}}, [405,413,500], {});
operation!(ImportRunPost, "POST", ImportRun, Runs,
    "write", {"body":{"sourceId?":"string","includeZcode?":"boolean","t3Preview?":"string","selection?":"ImportSelection"},
    "sources":SOURCES,"withPreview":"t3-code","withSelection":"single","invalidJson":"emptyObject"},
    [400,405,409,413,500,"invalid_type","invalid_value"], {"t3PreviewHexBytes":PREVIEW_HEX});
operation!(ImportAutosync, "POST", ImportAutosync, Autosync,
    "write", {"body":{"enabled":"boolean"}}, [400,405,413,500,"invalid_type"], {});
operation!(ImportFile, "POST", ImportChatgptExport, FileRun,
    "write", {"body":{"filePath":"string"}}, [400,404,405,413,500,"invalid_type","too_small","too_big"],
    {"filePathUtf16":[PATH_MIN,PATH_MAX]});
operation!(ImportConversation, "GET", ImportConversation, Provenance,
    "localRead", {"query":{"workspaceId":"string","conversationId":"string","checkUpstream?":"string"}},
    [400,405,413,500,"too_big"], {"idScalars":ID_QUERY,"checkUpstreamScalars":FLAG_QUERY});
operation!(ImportSync, "POST", ImportSync, Sync,
    "write", {"body":{"workspaceId":"string","conversationId":"string"}},
    [400,405,413,500,"invalid_type","too_small","too_big"], {"idUtf16":[1,SYNC_MAX]});
operation!(ArchiveProjects, "GET", ArchiveWorkspaces, Projects,
    "read", {"query":{}}, [405,413,500], {"rowsPerList":CENSUS_MAX});
operation!(ArchiveRemove, "DELETE", ArchiveWorkspaces, DeletedProjects,
    "write", {"body":{"workspaceIds":"string[]"},"strict":true},
    [400,405,413,500,"removed_projects_delete_invalid","invalid_json"],
    {"workspaceIds":[1,REMOVED_BATCH],"idAsciiBytes":[1,ARCHIVE_ID]});
operation!(ArchiveDelete, "DELETE", ArchiveDelete, DeletedChats,
    "write", {"body":{"projectId":"string","conversationIds":"Reference[]"},"strict":true,
    "projectless":PROJECTLESS_SCOPE},
    [400,405,413,500,"archive_delete_invalid","invalid_json","changed","running","forbidden","error"],
    {"conversationIds":[1,CHAT_BATCH],"idAsciiBytes":[1,ARCHIVE_ID],"conversationIdUtf16":[1,CHAT_UTF16]});
operation!(ArchiveSweep, "GET", ArchiveSweep, Sweep<'a>,
    "read", {"query":{"preview?":"string","previewDays?":"string"}},
    [400,405,413,500,"archive_sweep_plan_query_invalid","too_big","invalid_format"],
    {"previewScalars":FLAG_QUERY,"previewDaysDigits":[1,DAYS_DIGITS]});

pub fn archive_import_contracts() -> Value {
    json!([
        ImportSources::declaration(), ImportStatus::declaration(), ImportRunPost::declaration(),
        ImportAutosync::declaration(), ImportFile::declaration(), ImportConversation::declaration(),
        ImportSync::declaration(), ArchiveProjects::declaration(), ArchiveRemove::declaration(),
        ArchiveDelete::declaration(), ArchiveSweep::declaration()
    ])
}
