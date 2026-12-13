-- 130_vault_keyring_wrapped_keys.up.sql
-- Envelope encryption for the vault keyring. Data keys were kept as plain
-- base64 in vault_keyring.ciphertext, beside the vault_secrets they protect,
-- so the database file or any backup of it opened every secret. They are now
-- stored wrapped under a master key the server takes from configuration
-- (PROMPTSHEON_VAULT_MASTER_KEY) and never writes here.
--
-- The master key is not reachable from SQL, so the keys already stored are
-- wrapped by the server at startup (VaultRepo.secureKeyring), in one
-- transaction, before any secret is read. This migration only:
--
-- 1. Retires the development key 037 seeded ('dev-key-2026'). Its bytes are
--    derived from a string in the source, so it protects nothing: it stops
--    being the active key here, its placeholder value is cleared, and the
--    row stays only as a marker that startup must move every value it
--    encrypted onto a fresh wrapped key and then delete it.
-- 2. Refuses, from now on, any keyring value that is not a wrapped key
--    ('kek-v1:' prefix). Legacy rows keep their value until startup wraps
--    them; nothing can write a plain key again.
--
-- Running it again changes nothing. Undoing it means dropping the two
-- triggers; the retired development key is not restored, and wrapped values
-- stay wrapped (code before this migration fails on them with an invalid key
-- length, rather than reading anything).

UPDATE vault_keyring SET active = 0, ciphertext = NULL WHERE fingerprint = 'dev-key-2026';

CREATE TRIGGER IF NOT EXISTS vault_keyring_wrapped_insert
BEFORE INSERT ON vault_keyring
WHEN NEW.ciphertext IS NOT NULL AND substr(NEW.ciphertext, 1, 7) <> 'kek-v1:'
BEGIN
    SELECT RAISE(ABORT, 'vault keyring keys must be stored wrapped under the master key');
END;

CREATE TRIGGER IF NOT EXISTS vault_keyring_wrapped_update
BEFORE UPDATE OF ciphertext ON vault_keyring
WHEN NEW.ciphertext IS NOT NULL AND substr(NEW.ciphertext, 1, 7) <> 'kek-v1:'
BEGIN
    SELECT RAISE(ABORT, 'vault keyring keys must be stored wrapped under the master key');
END;
