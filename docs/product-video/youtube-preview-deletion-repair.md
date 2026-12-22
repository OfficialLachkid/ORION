# YouTube Preview Deletion Recovery

YouTube `videos.delete` is idempotent in ORION. A `404` response whose API reason is
`videoNotFound` means the requested absent state already holds. ORION records the preview as
deleted and stores `deleted_preview_already_absent: true`. Authentication, permission, quota,
network, and other API failures remain `delete_failed`.

Historical rows are repaired only by explicit publication ID. The command is dry-run by default,
selects only the requested rows, and accepts at most 20 IDs per run.

```powershell
npm run product-video:repair-youtube-preview-deletes -- `
  --publication-ids publication-one,publication-two `
  --cleanup-discord
```

Review the JSON report. Apply the same bounded set only after every row reports `repair_due`:

```powershell
npm run product-video:repair-youtube-preview-deletes -- `
  --publication-ids publication-one,publication-two `
  --cleanup-discord `
  --apply
```

`--cleanup-discord` deletes the obsolete review card only when `--apply` is present. A missing
Discord message is treated as already cleaned. The durable Supabase row remains the authority.
