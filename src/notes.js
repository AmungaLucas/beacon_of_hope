// Private note synchronization endpoints (account-scoped).
// The mobile notebook is device-local today; these endpoints exist for the
// account-linked sync milestone. Records are scoped by account ID and note ID;
// stale revision writes are rejected with 409. No staff endpoint can browse
// anybody's notes.
import { Router } from 'express';
import { exec, query, tx } from './db.js';
import { requireAuth } from './auth.js';
import { ApiError, asyncHandler, cleanText, clampInt, nowIso } from './util.js';

export const notesRouter = Router();

function noteToApi(row) {
  return {
    id: row.id,
    revision: row.revision,
    title: row.title,
    body: row.body ?? '',
    html: row.html ?? '',
    kind: row.kind,
    preacher: row.preacher,
    church: row.church,
    sermonDate: row.sermon_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

notesRouter.use(requireAuth);

notesRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const rows = await query(
      'SELECT * FROM notes WHERE user_id = ? ORDER BY updated_at DESC LIMIT 500',
      [req.user.id],
    );
    res.json(rows.map(noteToApi));
  }),
);

notesRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM notes WHERE user_id = ? AND id = ?', [req.user.id, req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That note was not found on the server.', 'NOT_FOUND');
    res.json(noteToApi(rows[0]));
  }),
);

notesRouter.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const noteId = String(req.params.id || '').slice(0, 80);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(noteId))
      throw new ApiError(400, 'This note id is invalid.', 'NOTE_ID_INVALID');
    const note = req.body?.note ?? {};
    const expectedRevision = req.body?.revision;
    if (!Number.isFinite(Number(expectedRevision)) || Number(expectedRevision) < 0)
      throw new ApiError(400, 'Include the note revision you are syncing from.', 'REVISION_REQUIRED');

    const kind = note.kind === 'sermon' ? 'sermon' : 'reflection';
    const result = await tx(async (api) => {
      const existing = await api.query('SELECT * FROM notes WHERE user_id = ? AND id = ?', [req.user.id, noteId]);
      const now = nowIso();
      if (!existing.length) {
        if (Number(expectedRevision) !== 0)
          throw new ApiError(409, 'This note was removed on another device. Reload your notebook.', 'NOTE_CONFLICT');
        const created = {
          id: noteId,
          revision: 1,
          title: cleanText(note.title, 200),
          body: cleanText(note.body, 200000),
          html: cleanText(note.html, 400000),
          kind,
          preacher: cleanText(note.preacher, 120),
          church: cleanText(note.church, 120),
          sermon_date: cleanText(note.sermonDate, 10),
          created_at: now,
          updated_at: now,
        };
        await api.exec(
          `INSERT INTO notes (user_id, id, revision, title, body, html, kind, preacher, church, sermon_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [req.user.id, created.id, created.revision, created.title, created.body, created.html, created.kind,
            created.preacher, created.church, created.sermon_date, created.created_at, created.updated_at],
        );
        return created;
      }
      const record = existing[0];
      if (record.revision !== Number(expectedRevision))
        throw new ApiError(409, 'This note changed on another device. Reload it before saving.', 'NOTE_CONFLICT');
      const updated = {
        revision: record.revision + 1,
        title: cleanText(note.title, 200),
        body: cleanText(note.body, 200000),
        html: cleanText(note.html, 400000),
        kind,
        preacher: cleanText(note.preacher, 120),
        church: cleanText(note.church, 120),
        sermon_date: cleanText(note.sermonDate, 10),
        updated_at: now,
      };
      await api.exec(
        `UPDATE notes SET revision = ?, title = ?, body = ?, html = ?, kind = ?, preacher = ?, church = ?,
          sermon_date = ?, updated_at = ? WHERE user_id = ? AND id = ?`,
        [updated.revision, updated.title, updated.body, updated.html, updated.kind, updated.preacher,
          updated.church, updated.sermon_date, updated.updated_at, req.user.id, noteId],
      );
      return { ...record, ...updated };
    });
    res.json(noteToApi(result));
  }),
);

notesRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const result = await exec('DELETE FROM notes WHERE user_id = ? AND id = ?', [req.user.id, req.params.id]);
    if (!result.changes) throw new ApiError(404, 'That note was not found on the server.', 'NOT_FOUND');
    res.status(204).end();
  }),
);
