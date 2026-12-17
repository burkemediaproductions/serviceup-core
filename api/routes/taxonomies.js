import {checkPermission} from '../middleware/checkPermission.js';
// api/routes/taxonomies.js
// Express router for tenant-scoped taxonomy CRUD.

import express from 'express';

const router = express.Router();
router.use((req,res,next)=> req.method==="GET" ? next() : checkPermission("manage_content_types")(req,res,next));

function mapRow(row) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    slug: row.slug,
    label: row.label,
    // expose both camelCase & snake_case for convenience
    isHierarchical: row.is_hierarchical,
    is_hierarchical: row.is_hierarchical,
    isVisible: row.is_visible,
    is_visible: row.is_visible,
    created_at: row.created_at,
  };
}

// GET /api/taxonomies
router.get('/', async (req, res) => {
  try {
    const { rows } = await req.db.query(
      `
      SELECT id, tenant_id, slug, label, is_hierarchical, is_visible, created_at
      FROM taxonomies
      WHERE tenant_id = $1
      ORDER BY created_at ASC
    `,
      [req.tenantId],
    );

    res.json({ ok: true, taxonomies: rows.map(mapRow) });
  } catch (err) {
    console.error('[GET /api/taxonomies] error', err);
    res
      .status(500)
      .json({ ok: false, error: 'Failed to load taxonomies', detail: err.message });
  }
});

// GET /api/taxonomies/:id/terms
// Supplies the shared Link field with tenant-scoped taxonomy destinations.
router.get('/:id/terms', async (req, res) => {
  try {
    const taxonomy = await req.db.query(
      `SELECT id, slug, label FROM taxonomies WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [req.params.id, req.tenantId],
    );
    if (!taxonomy.rows.length) {
      return res.status(404).json({ ok: false, error: 'Taxonomy not found.' });
    }
    const { rows } = await req.db.query(
      `SELECT id, taxonomy_id, parent_id, name, slug, description
       FROM terms
       WHERE taxonomy_id = $1 AND tenant_id = $2
       ORDER BY name ASC`,
      [req.params.id, req.tenantId],
    );
    res.json({ ok: true, taxonomy: taxonomy.rows[0], terms: rows });
  } catch (err) {
    console.error('[GET /api/taxonomies/:id/terms] error', err);
    res.status(500).json({ ok: false, error: 'Failed to load taxonomy terms', detail: err.message });
  }
});

// POST /api/taxonomies/:id/terms — reusable term creation for taxonomy dropdowns.
router.post('/:id/terms', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const slug = String(req.body?.slug || '').trim().toLowerCase();
  if (!name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || name.length > 160) {
    return res.status(400).json({ ok: false, error: 'A valid term name and slug are required.' });
  }
  try {
    const found = await req.db.query('SELECT id FROM taxonomies WHERE id=$1 AND tenant_id=$2', [req.params.id,req.tenantId]);
    if (!found.rows.length) return res.status(404).json({ ok: false, error: 'Taxonomy not found.' });
    const result = await req.db.query(
      'INSERT INTO terms (tenant_id,taxonomy_id,name,slug,description) VALUES ($1,$2,$3,$4,$5) RETURNING id,taxonomy_id,name,slug,description',
      [req.tenantId, req.params.id, name, slug, '']);
    return res.status(201).json({ ok:true, term: result.rows[0] });
  } catch(err) {
    if(err.code==='23505') return res.status(409).json({ok:false,error:'That term already exists.'});
    console.error('[POST taxonomy term]',err);return res.status(500).json({ok:false,error:'Could not create taxonomy term.'});
  }
});

// POST /api/taxonomies
router.post('/', async (req, res) => {
  const { slug, label, is_hierarchical, isHierarchical } = req.body || {};

  const finalSlug = (slug || '').trim();
  const finalLabel = (label || '').trim();
  const finalHier = Boolean(
    typeof is_hierarchical === 'boolean' ? is_hierarchical : isHierarchical,
  );

  if (!finalSlug || !finalLabel) {
    return res.status(400).json({
      ok: false,
      error: 'Slug and label are required to create a taxonomy.',
    });
  }

  try {
    const { rows } = await req.db.query(
      `
      INSERT INTO taxonomies (tenant_id, slug, label, is_hierarchical, is_visible)
      VALUES ($1, $2, $3, $4, TRUE)
      RETURNING id, tenant_id, slug, label, is_hierarchical, is_visible, created_at
    `,
      [req.tenantId, finalSlug, finalLabel, finalHier],
    );

    res.status(201).json({ ok: true, taxonomy: mapRow(rows[0]) });
  } catch (err) {
    // 23505 = unique_violation
    if (err.code === '23505') {
      return res.status(400).json({
        ok: false,
        error: 'A taxonomy with that slug already exists.',
      });
    }

    console.error('[POST /api/taxonomies] error', err);
    res
      .status(500)
      .json({ ok: false, error: 'Failed to create taxonomy', detail: err.message });
  }
});

// PATCH /api/taxonomies/:id
router.patch('/:id', async (req, res) => {
  const { id } = req.params;
  const { slug, label, is_hierarchical, isHierarchical, is_visible } = req.body || {};

  const fields = [];
  const values = [];
  let idx = 1;

  if (typeof slug === 'string') {
    fields.push(`slug = $${idx++}`);
    values.push(slug.trim());
  }
  if (typeof label === 'string') {
    fields.push(`label = $${idx++}`);
    values.push(label.trim());
  }
  if (typeof is_hierarchical === 'boolean' || typeof isHierarchical === 'boolean') {
    fields.push(`is_hierarchical = $${idx++}`);
    values.push(
      Boolean(
        typeof is_hierarchical === 'boolean' ? is_hierarchical : isHierarchical,
      ),
    );
  }
  if (typeof is_visible === 'boolean') {
    fields.push(`is_visible = $${idx++}`);
    values.push(is_visible);
  }

  if (!fields.length) {
    return res.status(400).json({ ok: false, error: 'No fields to update.' });
  }

  values.push(id);
  values.push(req.tenantId);

  const sql = `
    UPDATE taxonomies
       SET ${fields.join(', ')}
     WHERE id = $${idx++}
       AND tenant_id = $${idx}
     RETURNING id, tenant_id, slug, label, is_hierarchical, is_visible, created_at
  `;

  try {
    const { rows } = await req.db.query(sql, values);
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: 'Taxonomy not found.' });
    }
    res.json({ ok: true, taxonomy: mapRow(rows[0]) });
  } catch (err) {
    console.error('[PATCH /api/taxonomies/:id] error', err);
    res
      .status(500)
      .json({ ok: false, error: 'Failed to update taxonomy', detail: err.message });
  }
});

// DELETE /api/taxonomies/:id
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const { rowCount } = await req.db.query(
      'DELETE FROM taxonomies WHERE id = $1 AND tenant_id = $2',
      [id, req.tenantId],
    );
    if (!rowCount) {
      return res.status(404).json({ ok: false, error: 'Taxonomy not found.' });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[DELETE /api/taxonomies/:id] error', err);
    res
      .status(500)
      .json({ ok: false, error: 'Failed to delete taxonomy', detail: err.message });
  }
});

export default router;
