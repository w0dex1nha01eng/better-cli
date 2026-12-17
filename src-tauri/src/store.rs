use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{path::Path, sync::Mutex};

pub struct Store(pub Mutex<Connection>);

#[derive(Serialize, Debug)]
pub struct Account {
    pub id: i64,
    pub label: String,
}
#[derive(Serialize)]
pub struct Project {
    pub id: i64,
    pub path: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Library {
    accounts: Vec<Account>,
    projects: Vec<Project>,
    active_account: i64,
    active_project: Option<i64>,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Change {
    Load,
    Project { path: String },
    SelectProject { id: i64 },
    ForgetProject { id: i64 },
    AddAccount { label: String },
    SelectAccount { id: i64 },
    SelectPair { project: i64, account: i64 },
    RenameAccount { id: i64, label: String },
}

fn label_checked(s: &str) -> Result<&str, String> {
    let s = s.trim();
    if s.is_empty() || s.chars().count() > 40 || s.chars().any(char::is_control) {
        return Err("请填写 1 至 40 个字符的账号名称".into());
    }
    Ok(s)
}

impl Store {
    pub fn open(root: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(root).map_err(err)?;
        let conn = Connection::open(root.join("studio.sqlite3")).map_err(err)?;
        conn.execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT UNIQUE NOT NULL);
             CREATE TABLE IF NOT EXISTS projects(id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE);
             CREATE TABLE IF NOT EXISTS selection(
               id INTEGER PRIMARY KEY CHECK(id=1),
               account INTEGER NOT NULL REFERENCES accounts(id),
               project INTEGER REFERENCES projects(id) ON DELETE SET NULL);
             INSERT OR IGNORE INTO accounts(id,label) VALUES(1,'本机 CLI');
             INSERT OR IGNORE INTO selection(id,account,project) VALUES(1,1,NULL);"
        ).map_err(err)?;
        let store = Self(Mutex::new(conn));
        if store.load()?.projects.is_empty() {
            if let Ok(path) = std::env::var("CODEX_STUDIO_PROJECT") {
                if Path::new(&path).is_dir() {
                    store.change(Change::Project { path })?;
                }
            }
        }
        Ok(store)
    }

    pub fn active(&self) -> Result<(i64, Option<String>), String> {
        let conn = self.0.lock().map_err(err)?;
        conn.query_row(
            "SELECT s.account,p.path FROM selection s LEFT JOIN projects p ON p.id=s.project",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)
    }

    pub fn load(&self) -> Result<Library, String> {
        self.change(Change::Load)
    }

    pub fn change(&self, change: Change) -> Result<Library, String> {
        let mut conn = self.0.lock().map_err(err)?;
        let tx = conn.transaction().map_err(err)?;
        match change {
            Change::Load => (),
            Change::Project { path } => {
                if !Path::new(&path).is_absolute() || !Path::new(&path).is_dir() {
                    return Err("项目文件夹不存在或无法访问".into());
                }
                let path = dunce::canonicalize(path).map_err(err)?;
                let path = path.to_str().ok_or("文件夹路径不是有效的 UTF-8")?;
                tx.execute("INSERT OR IGNORE INTO projects(path) VALUES(?)", [path])
                    .map_err(err)?;
                tx.execute(
                    "UPDATE selection SET project=(SELECT id FROM projects WHERE path=?)",
                    [path],
                )
                .map_err(err)?;
            }
            Change::SelectProject { id } => {
                tx.execute("UPDATE selection SET project=?", [id])
                    .map_err(err)?;
            }
            Change::ForgetProject { id } => {
                tx.execute("DELETE FROM projects WHERE id=?", [id])
                    .map_err(err)?;
                tx.execute("UPDATE selection SET project=(SELECT max(id) FROM projects) WHERE project IS NULL",[]).map_err(err)?;
            }
            Change::AddAccount { label } => {
                tx.execute(
                    "INSERT INTO accounts(label) VALUES(?)",
                    [label_checked(&label)?],
                )
                .map_err(err)?;
                tx.execute("UPDATE selection SET account=?", [tx.last_insert_rowid()])
                    .map_err(err)?;
            }
            Change::SelectAccount { id } => {
                tx.execute("UPDATE selection SET account=?", [id])
                    .map_err(err)?;
            }
            Change::SelectPair { project, account } => {
                tx.execute(
                    "UPDATE selection SET project=?, account=?",
                    params![project, account],
                )
                .map_err(err)?;
            }
            Change::RenameAccount { id, label } => {
                tx.execute(
                    "UPDATE accounts SET label=? WHERE id=?",
                    params![label_checked(&label)?, id],
                )
                .map_err(err)?;
            }
        }
        let (active_account, active_project) = tx
            .query_row("SELECT account,project FROM selection", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .map_err(err)?;
        let accounts = tx
            .prepare("SELECT id,label FROM accounts ORDER BY id")
            .map_err(err)?
            .query_map([], |r| {
                Ok(Account {
                    id: r.get(0)?,
                    label: r.get(1)?,
                })
            })
            .map_err(err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(err)?;
        let projects = tx
            .prepare("SELECT id,path FROM projects ORDER BY id DESC")
            .map_err(err)?
            .query_map([], |r| {
                Ok(Project {
                    id: r.get(0)?,
                    path: r.get(1)?,
                })
            })
            .map_err(err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(Library {
            accounts,
            projects,
            active_account,
            active_project,
        })
    }
}
pub fn err(e: impl std::fmt::Display) -> String {
    let s = e.to_string();
    if s.contains("UNIQUE constraint failed: accounts.label") {
        "此账号名称已存在".to_string()
    } else {
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_library_across_accounts_and_restarts() {
        let root = std::env::temp_dir().join(format!(
            "studio-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db = Store::open(&root).unwrap();
        let folder = root.join("共享 工作区");
        std::fs::create_dir(&folder).unwrap();
        let path = dunce::canonicalize(&folder)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let first = db.change(Change::Project { path: path.clone() }).unwrap();
        let second = db
            .change(Change::AddAccount {
                label: "Work".into(),
            })
            .unwrap();
        assert_eq!(first.active_project, second.active_project);
        assert_ne!(first.active_account, second.active_account);
        assert!(db
            .change(Change::AddAccount {
                label: "Work".into()
            })
            .is_err());
        assert!(db.change(Change::SelectAccount { id: 999 }).is_err());
        drop(db);
        let db = Store::open(&root).unwrap();
        assert_eq!(db.active().unwrap(), (second.active_account, Some(path)));
        db.change(Change::SelectAccount { id: 1 }).unwrap();
        db.change(Change::ForgetProject {
            id: first.active_project.unwrap(),
        })
        .unwrap();
        assert!(folder.exists());
        drop(db);
        std::fs::remove_file(root.join("studio.sqlite3")).unwrap();
        std::fs::remove_dir(folder).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}
