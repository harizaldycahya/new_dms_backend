import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { pool } from '../../db.js'
import { requireAuth } from '../../middleware/auth.js'
import { requireMenu } from '../../middleware/access.js'

/* =====================================================================
   CM Cut > Ticket Step milik sebuah ticket
   Letakkan di: modules/cm-cut/cmTicketStep.routes.ts
   Daftarkan di app.ts:  app.use(cmTicketStepRouter)

   GET     /cm-cut/tickets/:ticketId/steps          -> daftar step (+ docs, remarks)
   POST    /cm-cut/tickets/:ticketId/steps          -> tambah step (+ docs), balikan 1 step lengkap
   PUT     /cm-cut/tickets/:ticketId/steps/:stepId  -> edit step (docs diganti kalau dikirim, dibiarkan kalau tidak)
   DELETE  /cm-cut/tickets/:ticketId/steps/:stepId  -> hapus step (soft delete)
   GET     /cm-cut/tickets/:ticketId/assets         -> asset di Section ticket
   GET     /cm-cut/tickets/:ticketId/managed-by     -> 'trias' | 'non trias' (dari core pada CID terdampak)
   ===================================================================== */

export const cmTicketStepRouter = Router()

const MENU = 'corrective-maintenance' // key menu di MENUS (access)
const LOCKED = ['closed', 'pending_approval'] // sama dengan LOCKED di frontend

cmTicketStepRouter.use('/cm-cut/tickets/:ticketId/steps', requireAuth)
cmTicketStepRouter.use('/cm-cut/tickets/:ticketId/assets', requireAuth)
cmTicketStepRouter.use('/cm-cut/tickets/:ticketId/managed-by', requireAuth)
const canEdit = requireMenu(MENU, 'edit')

cmTicketStepRouter.param('ticketId', (_req, res, next, value) => {
  if (/^\d{1,9}$/.test(String(value))) return next()
  res.status(404).json({ message: 'Ticket not found' })
})
cmTicketStepRouter.param('stepId', (_req, res, next, value) => {
  if (/^\d{1,9}$/.test(String(value))) return next()
  res.status(404).json({ message: 'Step not found' })
})

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next)

/* ---------- validasi ---------- */
// frontend mengirim ISO lengkap (new Date(datetimeLocal).toISOString())
const isoDt = z.string().datetime({ offset: true, message: 'Invalid date/time' })
const text = (max: number) => z.string().trim().max(max).default('')
const coord = (min: number, max: number, label: string) =>
  z
    .union([z.string().trim(), z.number(), z.null()])
    .optional()
    .transform((v, ctx) => {
      if (v == null || v === '') return null
      const n = Number(v)
      if (!Number.isFinite(n) || n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `${label} must be between ${min} and ${max}` })
        return z.NEVER
      }
      return n
    })

const docBody = z.object({
  latitude: coord(-90, 90, 'Latitude'),
  longitude: coord(-180, 180, 'Longitude'),
  severity: z.enum(['Critical', 'Major', 'Normal']).default('Critical'),
  submitted_at: isoDt.nullable().optional().transform((v) => v ?? null),
  remark: text(1000),
  file_name: text(255),
})
const docsArray = z.array(docBody).max(50, 'Too many documents')

// field yang dipakai tambah dan edit (docs ditentukan terpisah)
const stepFields = z.object({
  step_item_id: z.number().int().positive('Ticket Step is required'),
  worker: text(150),
  asset: text(150),
  picture_type: text(100),
  start_time: isoDt,
  end_time: isoDt.nullable().optional().transform((v) => v ?? null),
  counting: z.enum(['Counting', 'Delay']).default('Counting'),
  description: text(1000),
  reason: text(1000),
})

const endAfterStart = (b: { start_time: string; end_time: string | null }) =>
  !b.end_time || new Date(b.end_time) >= new Date(b.start_time)
const endAfterStartMsg = { message: 'End Time must not be before Start Time', path: ['end_time'] }

const createBody = stepFields
  .extend({ approver: text(150), docs: docsArray.default([]) })
  .refine(endAfterStart, endAfterStartMsg)
// edit: docs tidak dikirim = dokumen yang ada tidak disentuh (core trias, dokumen dari aplikasi mobile)
const updateBody = stepFields.extend({ docs: docsArray.optional() }).refine(endAfterStart, endAfterStartMsg)

/* ---------- query ---------- */
const SELECT_STEPS = `
  SELECT s.id, s.step_item_id, i.name AS step, c.name AS category,
         s.worker, s.asset, s.picture_type, s.start_time, s.end_time, s.counting,
         s.description, s.reason, s.status, s.approver, s.created_at,
         COALESCE((
           SELECT json_agg(json_build_object(
                    'id', d.id, 'latitude', d.latitude::text, 'longitude', d.longitude::text,
                    'severity', d.severity, 'submitted_at', d.submitted_at,
                    'remark', d.remark, 'file_name', d.file_name) ORDER BY d.id)
             FROM cm_ticket_step_doc d WHERE d.step_id = s.id), '[]'::json) AS docs,
         COALESCE((
           SELECT json_agg(json_build_object(
                    'id', r.id, 'text', r.text, 'by', r.by_name, 'at', r.created_at) ORDER BY r.created_at, r.id)
             FROM cm_ticket_step_remark r WHERE r.step_id = s.id), '[]'::json) AS remarks
    FROM cm_ticket_step s
    JOIN ticket_step_item i ON i.id = s.step_item_id
    JOIN ticket_step_category c ON c.id = i.category_id
   WHERE s.deleted_at IS NULL`

/** Ticket Step master harus ada dan aktif */
const stepItemExists = async (id: number) => {
  const r = await pool.query(
    `SELECT 1 FROM ticket_step_item i JOIN ticket_step_category c ON c.id = i.category_id
      WHERE i.id = $1 AND i.deleted_at IS NULL AND i.is_active AND c.deleted_at IS NULL AND c.is_active`,
    [id],
  )
  return !!r.rowCount
}

const insertDocs = async (
  client: { query: (sql: string, params: unknown[]) => Promise<unknown> },
  stepId: number | string | string[],
  docs: z.infer<typeof docsArray>,
) => {
  for (const d of docs) {
    await client.query(
      `INSERT INTO cm_ticket_step_doc (step_id, latitude, longitude, severity, submitted_at, remark, file_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [stepId, d.latitude, d.longitude, d.severity, d.submitted_at, d.remark, d.file_name],
    )
  }
}

/* ---------- LIST ---------- */
cmTicketStepRouter.get(
  '/cm-cut/tickets/:ticketId/steps',
  wrap(async (req, res) => {
    const t = await pool.query(`SELECT 1 FROM cm_cut WHERE pk = $1`, [req.params.ticketId])
    if (!t.rowCount) return res.status(404).json({ message: 'Ticket not found' })
    const { rows } = await pool.query(`${SELECT_STEPS} AND s.ticket_id = $1 ORDER BY s.start_time, s.id`, [
      req.params.ticketId,
    ])
    res.json(rows)
  }),
)

/* ---------- ASSET di Section ticket (untuk dropdown Asset di form step) ---------- */
cmTicketStepRouter.get(
  '/cm-cut/tickets/:ticketId/assets',
  wrap(async (req, res) => {
    const t = await pool.query(`SELECT 1 FROM cm_cut WHERE pk = $1 AND deleted_at IS NULL`, [req.params.ticketId])
    if (!t.rowCount) return res.status(404).json({ message: 'Ticket not found' })
    // asset = Point aktif di Section ticket (sama dengan yang tampil di Master Assets > Asset Inventory)
    const { rows } = await pool.query(
      `SELECT f.pk::text AS id, f.name, coalesce(f.category, '') AS asset_type
         FROM cm_cut t
         JOIN map_features f ON f.section_pk = t.section_pk AND f.replaced_at IS NULL AND f.geom_type = 'Point'
         JOIN sections x ON x.pk = f.section_pk AND x.deleted_at IS NULL
        WHERE t.pk = $1
        ORDER BY f.name, f.pk`,
      [req.params.ticketId],
    )
    res.json(rows)
  }),
)

/* ---------- MANAGED BY ----------
   CID ticket (cm_cut_customers.cids, text[]) = project_id + route_id + segment_id + section_id + core + customer_id
   tanpa pemisah, sama dengan buildCid di frontend. CID disusun ulang dari tabel core lalu dicocokkan.
   'trias' hanya kalau SEMUA core terdampak dikelola trias. Ticket campuran = 'non trias' supaya field
   Asset / Picture Type / Dokumen tetap bisa diisi untuk core non trias. Tidak ada core cocok = 'non trias'.

   SESUAIKAN: nama tabel core di bawah (`core`) kalau di databasemu beda (mis. `cores`). */
cmTicketStepRouter.get(
  '/cm-cut/tickets/:ticketId/managed-by',
  wrap(async (req, res) => {
    const t = await pool.query(`SELECT 1 FROM cm_cut WHERE pk = $1 AND deleted_at IS NULL`, [req.params.ticketId])
    if (!t.rowCount) return res.status(404).json({ message: 'Ticket not found' })

    const { rows } = await pool.query(
      `SELECT count(*) FILTER (WHERE co.managed_by = 'trias')::int AS trias,
              count(*) FILTER (WHERE co.managed_by <> 'trias')::int AS non_trias
         FROM cm_cut_customers cc
         CROSS JOIN LATERAL unnest(cc.cids) AS x(cid)
         JOIN core co
           ON concat(co.project_id, co.route_id, co.segment_id, co.section_id, co.core, co.customer_id) = x.cid
        WHERE cc.ticket_pk = $1`,
      [req.params.ticketId],
    )
    const { trias, non_trias } = rows[0]
    res.json({ managed_by: trias > 0 && non_trias === 0 ? 'trias' : 'non trias' })
  }),
)

/* ---------- CREATE ---------- */
cmTicketStepRouter.post(
  '/cm-cut/tickets/:ticketId/steps',
  canEdit,
  wrap(async (req, res) => {
    const b = createBody.safeParse(req.body)
    if (!b.success) return res.status(400).json({ message: b.error.issues[0].message })

    const t = await pool.query(`SELECT status FROM cm_cut WHERE pk = $1`, [req.params.ticketId])
    if (!t.rowCount) return res.status(404).json({ message: 'Ticket not found' })
    if (LOCKED.includes(t.rows[0].status)) return res.status(409).json({ message: 'Ticket is locked' })

    if (!(await stepItemExists(b.data.step_item_id))) return res.status(400).json({ message: 'Ticket Step not found' })

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const ins = await client.query(
        `INSERT INTO cm_ticket_step
           (ticket_id, step_item_id, worker, asset, picture_type, start_time, end_time,
            counting, description, reason, approver, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING id`,
        [
          req.params.ticketId, b.data.step_item_id, b.data.worker, b.data.asset, b.data.picture_type,
          b.data.start_time, b.data.end_time, b.data.counting, b.data.description, b.data.reason,
          b.data.approver, req.user!.id,
        ],
      )
      const stepId: number = ins.rows[0].id
      await insertDocs(client, stepId, b.data.docs)
      await client.query('COMMIT')

      const { rows } = await pool.query(`${SELECT_STEPS} AND s.id = $1`, [stepId])
      res.status(201).json(rows[0])
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw e
    } finally {
      client.release()
    }
  }),
)

/* ---------- UPDATE ---------- */
cmTicketStepRouter.put(
  '/cm-cut/tickets/:ticketId/steps/:stepId',
  canEdit,
  wrap(async (req, res) => {
    const b = updateBody.safeParse(req.body)
    if (!b.success) return res.status(400).json({ message: b.error.issues[0].message })

    const t = await pool.query(`SELECT status FROM cm_cut WHERE pk = $1`, [req.params.ticketId])
    if (!t.rowCount) return res.status(404).json({ message: 'Ticket not found' })
    if (LOCKED.includes(t.rows[0].status)) return res.status(409).json({ message: 'Ticket is locked' })

    const cur = await pool.query(
      `SELECT status, step_item_id FROM cm_ticket_step WHERE id = $1 AND ticket_id = $2 AND deleted_at IS NULL`,
      [req.params.stepId, req.params.ticketId],
    )
    if (!cur.rowCount) return res.status(404).json({ message: 'Step not found' })
    if (cur.rows[0].status === 'approved') return res.status(409).json({ message: 'Approved step cannot be edited' })

    // step master yang sudah dinonaktifkan tetap boleh dipertahankan, hanya ganti ke step lain yang harus aktif
    if (b.data.step_item_id !== Number(cur.rows[0].step_item_id) && !(await stepItemExists(b.data.step_item_id))) {
      return res.status(400).json({ message: 'Ticket Step not found' })
    }

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `UPDATE cm_ticket_step
            SET step_item_id = $1, worker = $2, asset = $3, picture_type = $4, start_time = $5,
                end_time = $6, counting = $7, description = $8, reason = $9
          WHERE id = $10 AND ticket_id = $11`,
        [
          b.data.step_item_id, b.data.worker, b.data.asset, b.data.picture_type, b.data.start_time,
          b.data.end_time, b.data.counting, b.data.description, b.data.reason,
          req.params.stepId, req.params.ticketId,
        ],
      )
      // docs dikirim = diganti sesuai isi form. docs tidak dikirim = dokumen yang ada tidak disentuh
      if (b.data.docs) {
        await client.query(`DELETE FROM cm_ticket_step_doc WHERE step_id = $1`, [req.params.stepId])
        await insertDocs(client, req.params.stepId, b.data.docs)
      }
      await client.query('COMMIT')

      const { rows } = await pool.query(`${SELECT_STEPS} AND s.id = $1`, [req.params.stepId])
      res.json(rows[0])
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw e
    } finally {
      client.release()
    }
  }),
)

/* ---------- DELETE (soft delete, remark dan dokumen tetap tersimpan di database) ---------- */
cmTicketStepRouter.delete(
  '/cm-cut/tickets/:ticketId/steps/:stepId',
  canEdit,
  wrap(async (req, res) => {
    const t = await pool.query(`SELECT status FROM cm_cut WHERE pk = $1`, [req.params.ticketId])
    if (!t.rowCount) return res.status(404).json({ message: 'Ticket not found' })
    if (LOCKED.includes(t.rows[0].status)) return res.status(409).json({ message: 'Ticket is locked' })

    const cur = await pool.query(
      `SELECT status FROM cm_ticket_step WHERE id = $1 AND ticket_id = $2 AND deleted_at IS NULL`,
      [req.params.stepId, req.params.ticketId],
    )
    if (!cur.rowCount) return res.status(404).json({ message: 'Step not found' })
    if (cur.rows[0].status === 'approved') return res.status(409).json({ message: 'Approved step cannot be deleted' })

    await pool.query(`UPDATE cm_ticket_step SET deleted_at = now() WHERE id = $1 AND ticket_id = $2`, [
      req.params.stepId,
      req.params.ticketId,
    ])
    res.json({ ok: true })
  }),
)