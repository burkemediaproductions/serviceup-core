import { Router } from 'express';
import authMiddleware from '../middleware/auth.js';

const router = Router();
const endpoint = '/content/:slug/:id/comments';

async function resolveEntry(req, res, next) {
  if (String(req.user?.role).toUpperCase() !== 'ADMIN') {
    return res.status(403).json({ error: 'Administrator access required' });
  }
  try {
    const { rows } = await req.db.query(
      `select e.id from entries e join content_types ct on ct.id = e.content_type_id
       where e.tenant_id = $1 and ct.tenant_id = $1 and ct.slug = $2
         and (e.id::text = $3 or e.slug = $3)
       order by (e.id::text = $3) desc limit 1`,
      [req.tenantId, req.params.slug, req.params.id],
    );
    if (!rows.length) return res.status(404).json({ error: 'Entry not found' });
    req.commentEntryId = rows[0].id;
    next();
  } catch (error) {
    next(error);
  }
}

router.get(endpoint, authMiddleware, resolveEntry, async (req, res, next) => {
  try {
    const { rows } = await req.db.query(
      `select c.id, c.body, c.created_at, coalesce(u.name, u.username) as author
       from entry_comments c left join users u on u.id = c.author_id
       where c.tenant_id = $1 and c.entry_id = $2
       order by c.created_at desc, c.id limit 100`,
      [req.tenantId, req.commentEntryId],
    );
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

router.post(endpoint, authMiddleware, resolveEntry, async (req, res, next) => {
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || Array.from(body).length > 4000) {
    return res.status(400).json({ error: 'Enter a comment between 1 and 4,000 characters' });
  }
  try {
    const { rows } = await req.db.query(
      `insert into entry_comments (tenant_id, entry_id, author_id, body)
       values ($1, $2, $3, $4) returning id, body, created_at`,
      [req.tenantId, req.commentEntryId, req.user.id, body],
    );
    res.status(201).json({ ...rows[0], author: req.user.name });
  } catch (error) {
    next(error);
  }
});

export default router;
