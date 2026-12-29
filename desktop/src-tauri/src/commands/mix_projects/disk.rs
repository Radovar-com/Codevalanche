use super::*;

// All names come from a fixed namespace, a digest, and a canonical UUID.
// The two existing kernel helpers check links and open relative to held folders.
pub(super) struct Disk {
    pub profile: PathBuf,
    pub scope: String,
    fs: ContainedFs,
    dirs: WorkspaceFs,
    folder: String,
}
impl Disk {
    pub fn open(profile: &Path, scope: String) -> Result<Self> {
        let fs = ContainedFs::open(FsGrant::new(profile, GrantMode::ReadWrite).map_err(|_| IO)?);
        let dirs = WorkspaceFs::open(fs.root()).map_err(|_| IO)?;
        Ok(Self {
            profile: profile.to_owned(),
            folder: format!("mix-projects-v2/{scope}"),
            scope,
            fs,
            dirs,
        })
    }
    fn name(&self, id: &str, leaf: &str) -> Result<String> {
        check(valid_id(id), INVALID)?;
        Ok(format!("{}/{id}/{leaf}", self.folder))
    }
    fn file(&self, name: &str) -> Result<File> {
        let target = self.fs.resolve(name, Access::Read).map_err(|_| CORRUPT)?;
        let file = self.dirs.open_file(&target).map_err(|_| CORRUPT)?;
        self.fs.resolve(name, Access::Read).map_err(|_| CORRUPT)?;
        Ok(file)
    }
    pub fn create(&self, id: &str) -> Result<AtomicWrite> {
        let source = self.name(id, "source.mp4")?;
        check(
            !self.fs.exists(&source).map_err(|_| IO)?
                && !self
                    .fs
                    .exists(&self.name(id, "project.json")?)
                    .map_err(|_| IO)?,
            CONFLICT,
        )?;
        let path = self.fs.resolve(&source, Access::Write).map_err(|_| IO)?;
        let options = AtomicWriteOptions {
            create_parents: true,
            ..AtomicWriteOptions::durable()
        };
        let limits = FsLimits {
            max_file_bytes: MAX_MEDIA,
            ..FsLimits::DEFAULT
        };
        AtomicWrite::begin_under(self.fs.root(), &path, &options, &limits).map_err(|_| IO)
    }
    pub fn media(&self, meta: &Recent) -> Result<File> {
        let source = self.file(&self.name(&meta.id, "source.mp4")?)?;
        check(
            source.metadata().map_err(|_| IO)?.len() == meta.size,
            CORRUPT,
        )?;
        Ok(source)
    }
    fn bytes(&self, id: &str) -> Result<Vec<u8>> {
        let name = self.name(id, "project.json")?;
        check(self.fs.exists(&name).map_err(|_| CORRUPT)?, CONFLICT)?;
        let file = self.file(&name)?;
        check(
            file.metadata().map_err(|_| IO)?.len() <= MAX_RECORD,
            CORRUPT,
        )?;
        let mut bytes = Vec::new();
        file.take(MAX_RECORD + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| IO)?;
        check(bytes.len() as u64 <= MAX_RECORD, CORRUPT)?;
        Ok(bytes)
    }
    pub fn project(&self, id: &str) -> Result<Project> {
        let p: Project = serde_json::from_slice(&self.bytes(id)?).map_err(|_| CORRUPT)?;
        check(
            p.recent.valid(&self.scope, id)
                && good_file(&p.file_name)
                && p.last_modified <= 8_640_000_000_000_000
                && p.sha256.len() == 64
                && p.sha256.bytes().all(|b| b.is_ascii_hexdigit()),
            CORRUPT,
        )?;
        p.edit.validate(p.recent.duration_ms).map_err(|_| CORRUPT)?;
        Ok(p)
    }
    pub fn list(&self) -> Result<Value> {
        #[derive(Deserialize)]
        struct Summary {
            recent: Recent,
        }
        if !self.fs.exists(&self.folder).map_err(|_| IO)? {
            return Ok(json!([]));
        }
        let names = self.dirs.names(Path::new(&self.folder)).map_err(|_| IO)?;
        let mut entries = Vec::new();
        for name in names {
            let Some(id) = name.to_str().filter(|s| valid_id(s)) else {
                continue;
            };
            // An uncommitted stage or a damaged record never hides the other projects.
            let Ok(bytes) = self.bytes(id) else { continue };
            let Ok(row) = serde_json::from_slice::<Summary>(&bytes) else {
                continue;
            };
            if row.recent.valid(&self.scope, id) && self.media(&row.recent).is_ok() {
                entries.push(row.recent);
            }
        }
        entries.sort_by_key(|r| std::cmp::Reverse(r.updated_at));
        Ok(json!(entries))
    }
    fn stage(&self, project: &Project) -> Result<codevalanche_contained_fs::StagedWrite> {
        let bytes = serde_json::to_vec(project).map_err(|_| INVALID)?;
        check(bytes.len() as u64 <= MAX_RECORD, INVALID)?;
        self.fs
            .stage_write(&self.name(&project.recent.id, "project.json")?, &bytes)
            .map_err(|_| IO)
    }
    pub fn publish(&self, source: AtomicWrite, project: Project) -> Result<Value> {
        let id = &project.recent.id;
        let media = self.name(id, "source.mp4")?;
        let meta = self.name(id, "project.json")?;
        check(
            !self.fs.exists(&media).map_err(|_| IO)? && !self.fs.exists(&meta).map_err(|_| IO)?,
            CONFLICT,
        )?;
        // Prepare both before publishing either. A crash before the final
        // rename leaves no visible project and can never damage a previous one.
        let staged = self.stage(&project)?;
        source.commit().map_err(|_| IO)?;
        if self.media(&project.recent).is_err() || staged.commit().is_err() {
            if matches!(self.fs.exists(&meta), Ok(false)) {
                let _ = self.fs.remove_file(&media);
            }
            return Err(IO);
        }
        Ok(json!(project.recent))
    }
    fn guarded(&self, id: &str, revision: u64) -> Result<(Project, File)> {
        check(
            self.fs
                .exists(&self.name(id, "project.json")?)
                .map_err(|_| CORRUPT)?,
            CONFLICT,
        )?;
        let file = self.file(&self.name(id, "source.mp4")?)?;
        // Cross-process CAS lock on the stable media, not on the replaceable JSON.
        file.try_lock().map_err(|_| CONFLICT)?;
        let p = self.project(id)?;
        check(p.recent.revision == revision, CONFLICT)?;
        check(
            file.metadata().map_err(|_| IO)?.len() == p.recent.size,
            CORRUPT,
        )?;
        Ok((p, file))
    }
    pub fn change(
        &self,
        id: &str,
        revision: u64,
        name: Option<String>,
        edit: Option<Edit>,
    ) -> Result<Value> {
        let (mut project, _lock) = self.guarded(id, revision)?;
        if let Some(name) = name {
            check(good_name(&name), "mix_project_name")?;
            project.recent.name = name;
        }
        if let Some(edit) = edit {
            edit.validate(project.recent.duration_ms)?;
            project.edit = edit;
        }
        check(revision < MAX_REVISION, CONFLICT)?;
        project.recent.revision += 1;
        project.recent.updated_at = now()?.max(project.recent.updated_at + 1);
        self.stage(&project)?.commit().map_err(|_| IO)?;
        Ok(json!(project.recent))
    }
    pub fn delete(&self, id: &str, revision: u64) -> Result<()> {
        let (_project, lock) = self.guarded(id, revision)?;
        // Delete only the two known files, with no recursive traversal.
        self.fs
            .remove_file(&self.name(id, "source.mp4")?)
            .map_err(|_| IO)?;
        self.fs
            .remove_file(&self.name(id, "project.json")?)
            .map_err(|_| IO)?;
        drop(lock);
        self.remove_empty(id);
        Ok(())
    }
    pub fn remove_empty(&self, id: &str) {
        if valid_id(id) {
            if let Ok(folder) = self.dirs.open_dir(Path::new(&self.folder)) {
                let _ = folder.remove_dir(id);
            }
        }
    }
}
