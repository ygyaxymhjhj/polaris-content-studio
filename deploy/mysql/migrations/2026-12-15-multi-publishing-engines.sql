-- Apply as MySQL admin on existing deployments before enabling multi-engine publishing:
--   docker exec -i polaris-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' \
--     < deploy/mysql/migrations/2026-12-15-multi-publishing-engines.sql
-- Safe to run multiple times (idempotent).

USE polaris_content_studio;

-- 1. social_accounts: multi-engine binding, normalized platform, grouping and routing toggle.
SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='engine_id'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN engine_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''postiz-default'' AFTER integration_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='external_account_id'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN external_account_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '''' AFTER engine_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='platform'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN platform VARCHAR(32) NOT NULL DEFAULT '''' AFTER provider');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='raw_provider'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN raw_provider VARCHAR(64) NOT NULL DEFAULT '''' AFTER platform');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='account_handle'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN account_handle VARCHAR(255) NULL AFTER account_name');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='native_account_id'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN native_account_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER account_handle');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='account_group_id'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN account_group_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER native_account_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='routing_enabled'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN routing_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER account_group_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='channel_type'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN channel_type VARCHAR(32) NULL AFTER routing_enabled');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_accounts' AND column_name='requires_reminder'), 'SELECT 1', 'ALTER TABLE social_accounts ADD COLUMN requires_reminder TINYINT(1) NOT NULL DEFAULT 0 AFTER channel_type');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

UPDATE social_accounts
   SET external_account_id = integration_id
 WHERE external_account_id = '';

UPDATE social_accounts
   SET raw_provider = provider
 WHERE raw_provider = '' AND provider <> '';

UPDATE social_accounts
   SET platform = CASE LOWER(provider)
     WHEN 'twitter' THEN 'x'
     WHEN 'linkedin-page' THEN 'linkedin'
     WHEN 'instagram-standalone' THEN 'instagram'
     ELSE LOWER(provider)
   END
 WHERE platform = '' AND provider <> '';

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='social_accounts' AND index_name='social_accounts_engine_external'), 'SELECT 1', 'ALTER TABLE social_accounts ADD UNIQUE KEY social_accounts_engine_external (engine_id, external_account_id)');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='social_accounts' AND index_name='social_accounts_group'), 'SELECT 1', 'ALTER TABLE social_accounts ADD INDEX social_accounts_group (account_group_id)');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

-- 2. social_connect_attempts: scope OAuth snapshot diffs to the target engine.
SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_connect_attempts' AND column_name='engine_id'), 'SELECT 1', 'ALTER TABLE social_connect_attempts ADD COLUMN engine_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''postiz-default'' AFTER user_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

-- 3. posts: YouTube category selection (required by Buffer on create).
SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='posts' AND column_name='youtube_category_id'), 'SELECT 1', 'ALTER TABLE posts ADD COLUMN youtube_category_id VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER video_media_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

-- 4. post_targets, draft_submissions, social_publishes: persist engine_id per target/attempt/audit.
SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='post_targets' AND column_name='engine_id'), 'SELECT 1', 'ALTER TABLE post_targets ADD COLUMN engine_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''postiz-default'' AFTER integration_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='draft_submissions' AND column_name='engine_id'), 'SELECT 1', 'ALTER TABLE draft_submissions ADD COLUMN engine_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''postiz-default'' AFTER integration_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_publishes' AND column_name='engine_id'), 'SELECT 1', 'ALTER TABLE social_publishes ADD COLUMN engine_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''postiz-default'' AFTER integration_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

-- 5. social_post_tracking: engine_id + structured last_error_kind.
SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_post_tracking' AND column_name='engine_id'), 'SELECT 1', 'ALTER TABLE social_post_tracking ADD COLUMN engine_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''postiz-default'' AFTER publish_audit_id');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_post_tracking' AND column_name='last_error_kind'), 'SELECT 1', 'ALTER TABLE social_post_tracking ADD COLUMN last_error_kind ENUM(''none'',''polling'',''publish'') NOT NULL DEFAULT ''none'' AFTER last_error');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

UPDATE social_post_tracking
   SET last_error_kind = CASE
     WHEN last_error IS NULL OR last_error = '' THEN 'none'
     WHEN last_error LIKE 'Postiz 状态查询失败%' OR last_error LIKE 'Postiz 尚未确认%' THEN 'polling'
     WHEN state = 'ERROR' THEN 'publish'
     ELSE 'polling'
   END
 WHERE last_error_kind = 'none' AND last_error IS NOT NULL AND last_error <> '';

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='social_post_tracking' AND index_name='social_tracking_engine_due'), 'SELECT 1', 'ALTER TABLE social_post_tracking ADD INDEX social_tracking_engine_due (engine_id, confirmed_at, next_check_at)');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

-- 6. social_notification_outbox: scope failure deduplication to (failure_engine_id, failure_postiz_post_id).
SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='social_notification_outbox' AND column_name='failure_engine_id'), 'SELECT 1', 'ALTER TABLE social_notification_outbox ADD COLUMN failure_engine_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER payload');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

UPDATE social_notification_outbox
   SET failure_engine_id = 'postiz-default'
 WHERE failure_postiz_post_id IS NOT NULL AND failure_engine_id IS NULL;

SET @migration_sql = IF(
  EXISTS(SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='social_notification_outbox' AND index_name='social_notification_failure_post')
  AND NOT EXISTS(SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='social_notification_outbox' AND index_name='social_notification_failure_post' AND column_name='failure_engine_id'),
  'ALTER TABLE social_notification_outbox DROP INDEX social_notification_failure_post',
  'SELECT 1'
);
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @migration_sql = IF(EXISTS(SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='social_notification_outbox' AND index_name='social_notification_failure_post'), 'SELECT 1', 'ALTER TABLE social_notification_outbox ADD UNIQUE KEY social_notification_failure_post (failure_engine_id, failure_postiz_post_id)');
PREPARE migration_statement FROM @migration_sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

-- 7. media_engine_uploads: per-engine media receipts (no permanent file duplication on Polaris).
CREATE TABLE IF NOT EXISTS media_engine_uploads (
  media_kind ENUM('image','video') NOT NULL,
  media_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  engine_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  owner_user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  external_media_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  external_url VARCHAR(4096) NOT NULL,
  expires_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (media_kind, media_id, engine_id),
  INDEX media_engine_uploads_owner (owner_user_id, media_kind, media_id),
  CONSTRAINT media_engine_uploads_owner_fk FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

INSERT IGNORE INTO media_engine_uploads
  (media_kind, media_id, engine_id, owner_user_id, external_media_id, external_url, expires_at, created_at)
SELECT 'image', i.id, 'postiz-default', i.owner_user_id, i.postiz_media_id, i.postiz_path, NULL, i.created_at
  FROM image_uploads AS i
  LEFT JOIN media_engine_uploads AS r ON r.media_kind='image' AND r.media_id=i.id
 WHERE r.media_id IS NULL AND i.postiz_media_id <> '' AND i.postiz_path <> '';

INSERT IGNORE INTO media_engine_uploads
  (media_kind, media_id, engine_id, owner_user_id, external_media_id, external_url, expires_at, created_at)
SELECT 'video', v.id, 'postiz-default', v.owner_user_id, v.postiz_media_id, v.postiz_path, NULL, v.created_at
  FROM video_uploads AS v
  LEFT JOIN media_engine_uploads AS r ON r.media_kind='video' AND r.media_id=v.id
 WHERE r.media_id IS NULL AND v.postiz_media_id <> '' AND v.postiz_path <> '';

GRANT SELECT, INSERT, UPDATE ON polaris_content_studio.media_engine_uploads TO 'polaris_app'@'%';
