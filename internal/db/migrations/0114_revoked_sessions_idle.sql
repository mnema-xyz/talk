-- A session ended by inactivity alone is told apart from one signed out on purpose:
-- the web client keeps the unsent text of the first (header Mnema-Session-State: expired).
ALTER TABLE revoked_sessions ADD COLUMN idle BOOLEAN NOT NULL DEFAULT FALSE;
