CREATE TABLE input_reference_previews_by_preset (
  bundle_id TEXT NOT NULL REFERENCES input_bundles(id) ON DELETE CASCADE,
  entrypoint TEXT NOT NULL,
  preset TEXT NOT NULL CHECK (preset IN ('desktop', 'narrow')),
  renderer_image TEXT NOT NULL,
  receipt TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY(bundle_id, entrypoint, preset)
);

INSERT INTO input_reference_previews_by_preset(bundle_id, entrypoint, preset, renderer_image, receipt, bytes)
SELECT bundle_id, entrypoint, 'desktop', renderer_image, receipt, bytes FROM input_reference_previews;

DROP TABLE input_reference_previews;
ALTER TABLE input_reference_previews_by_preset RENAME TO input_reference_previews;
