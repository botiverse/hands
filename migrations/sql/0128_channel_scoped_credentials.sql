-- Channel limits on deploy credentials. A JSON array of channel ids the
-- credential may publish to; NULL means every channel (unchanged behaviour).
-- A credential with a list may only make writes the server can tie to one of
-- those channels; every other write is refused. A corrupt or empty stored list
-- refuses every write.
ALTER TABLE app_deploy_tokens ADD COLUMN channel_ids_json TEXT;

-- Copied onto each token a trusted publisher's exchange mints.
ALTER TABLE app_github_trusted_publishers ADD COLUMN channel_ids_json TEXT;
