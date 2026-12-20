export const GITHUB_SOURCE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS github_source_cleanup (
    doc_id VARCHAR(128) PRIMARY KEY, through_version INT NOT NULL,
    attempts INT NOT NULL DEFAULT 0, next_attempt DATETIME(6) NOT NULL,
    INDEX ix_github_cleanup_due(next_attempt)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS github_source_sync (
    source_id VARCHAR(64) PRIMARY KEY, lease_id VARCHAR(36) NULL, lease_until DATETIME(6) NULL,
    state VARCHAR(24) NOT NULL, revision VARCHAR(64) NULL, checked_at DATETIME(6) NULL,
    error VARCHAR(128) NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS github_source_files (
    source_id VARCHAR(64) NOT NULL, doc_id VARCHAR(128) NOT NULL, path VARCHAR(500) NOT NULL,
    blob_sha VARCHAR(64) NOT NULL, active BOOLEAN NOT NULL,
    PRIMARY KEY (source_id, doc_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];
