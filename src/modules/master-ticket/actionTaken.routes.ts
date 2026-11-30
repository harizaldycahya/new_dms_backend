import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { pool } from '../../db.js'
import { requireAuth } from '../../middleware/auth.js'
import { requireMenu } from '../../middleware/access.js'

/* =====================================================================
   Master Ticket > Action Taken  (daftar datar, tanpa hirarki)
   Letakkan di: modules/master-ticket/actionTaken.routes.ts
   Daftarkan di app.ts:  app.use(actionTakenRouter)
   ===================================================================== */

export const actionTakenRouter = Router()

const MENU = 'master-ticket' // sama dengan rootCause.routes.ts

actionTakenRouter.use('/master-ticket/action-taken', requireAuth)
const canEdit = requireMenu(MENU, 'edit')

actionTakenRouter.param('id', (_req, res, next, value) => {
  if (/^\d{1,9}$/.test(String(value))) return next()
  res.status(404).json({ message: 'Item not found' })
})

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next)

const pgCode = (e: unknown) => (e as { code?: string }).code
const DUPLICATE = 'This Action Taken already exists'

const nameField = z.string().trim().min(1, 'Name is required').max(150, 'Name must be at most 150 characters')
const createBody = z.object({ name: nameField, is_active: z.boolean().default(true) })
const patchBody = z.object({ name: nameField.optional(), is_active: z.boolean().optional() })

/* ---------- LIST (semua, aktif dan tidak aktif; UI yang menyaring) ---------- */
actionTakenRouter.get(
  '/master-ticket/action-taken',
  wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT id, name, is_active FROM action_taken WHERE deleted_at IS NULL ORDER BY name`,
    )
    res.json({ items: rows })
  }),
)

/* ---------- ADD ---------- */
actionTakenRouter.post(
  '/master-ticket/action-taken',
  canEdit,
  wrap(async (req, res) => {
    const b = createBody.safeParse(req.body)
    if (!b.success) return res.status(400).json({ message: b.error.issues[0].message })
    try {
      const { rows } = await pool.query(
        `INSERT INTO action_taken (name, is_active, created_by) VALUES ($1, $2, $3)
         RETURNING id, name, is_active`,
        [b.data.name, b.data.is_active, req.user!.id],
      )
      res.status(201).json(rows[0])
    } catch (e) {
      if (pgCode(e) === '23505') return res.status(409).json({ message: DUPLICATE })
      throw e
    }
  }),
)

/* ---------- EDIT (partial: hanya field yang dikirim yang diubah) ---------- */
actionTakenRouter.patch(
  '/master-ticket/action-taken/:id',
  canEdit,
  wrap(async (req, res) => {
    const b = patchBody.safeParse(req.body)
    if (!b.success) return res.status(400).json({ message: b.error.issues[0].message })

    const sets: string[] = []
    const params: unknown[] = []
    const add = (col: string, v: unknown) => {
      params.push(v)
      sets.push(`${col} = $${params.length}`)
    }
    if (b.data.name !== undefined) add('name', b.data.name)
    if (b.data.is_active !== undefined) add('is_active', b.data.is_active)
    if (sets.length === 0) return res.status(400).json({ message: 'Nothing to update' })

    params.push(req.params.id)
    try {
      const { rows } = await pool.query(
        `UPDATE action_taken SET ${sets.join(', ')}, updated_at = now()
         WHERE id = $${params.length} AND deleted_at IS NULL
         RETURNING id, name, is_active`,
        params,
      )
      if (!rows[0]) return res.status(404).json({ message: 'Item not found' })
      res.json(rows[0])
    } catch (e) {
      if (pgCode(e) === '23505') return res.status(409).json({ message: DUPLICATE })
      throw e
    }
  }),
)

/* ---------- DELETE (soft delete) ---------- */
actionTakenRouter.delete(
  '/master-ticket/action-taken/:id',
  canEdit,
  wrap(async (req, res) => {
    const { rowCount } = await pool.query(
      `UPDATE action_taken SET deleted_at = now(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL`,
      [req.params.id, req.user!.id],
    )
    if (!rowCount) return res.status(404).json({ message: 'Item not found' })
    res.json({ ok: true })
  }),
)