import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { pool } from '../../db.js'
import { requireAuth } from '../../middleware/auth.js'
import { requireMenu } from '../../middleware/access.js'

/* =====================================================================
   Master Ticket > Ticket Step  (hirarki: Category > Step)
   Letakkan di: modules/master-ticket/ticketStep.routes.ts
   Daftarkan di app.ts:  app.use(ticketStepRouter)

   GET    /master-ticket/ticket-step/tree             -> { categories, items }
   POST   /master-ticket/ticket-step/:level           (level = category | item)
   PATCH  /master-ticket/ticket-step/:level/:id
   DELETE /master-ticket/ticket-step/:level/:id       (soft delete; category ikut menghapus step di bawahnya)
   GET    /master-ticket/ticket-step/:level/:id/impact -> { items }
   ===================================================================== */

export const ticketStepRouter = Router()

const MENU = 'master-ticket' // sama dengan rootCause.routes.ts & actionTaken.routes.ts

ticketStepRouter.use('/master-ticket/ticket-step', requireAuth)
const canEdit = requireMenu(MENU, 'edit')

type Level = 'category' | 'item'
const TABLE: Record<Level, string> = { category: 'ticket_step_category', item: 'ticket_step_item' }
// kolom yang dikirim ke UI; parent_id untuk step = category_id
const RETURNING: Record<Level, string> = {
  category: 'id, name, is_active, NULL::int AS parent_id',
  item: 'id, name, is_active, category_id AS parent_id',
}
const DUPLICATE: Record<Level, string> = {
  category: 'This Category already exists',
  item: 'This Step already exists in that Category',
}

ticketStepRouter.param('level', (_req, res, next, value) => {
  if (value === 'category' || value === 'item') return next()
  res.status(404).json({ message: 'Item not found' })
})

ticketStepRouter.param('id', (_req, res, next, value) => {
  if (/^\d{1,9}$/.test(String(value))) return next()
  res.status(404).json({ message: 'Item not found' })
})

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next)

const pgCode = (e: unknown) => (e as { code?: string }).code

const nameField = (level: Level) =>
  level === 'category'
    ? z.string().trim().min(1, 'Name is required').max(100, 'Name must be at most 100 characters')
    : z.string().trim().min(1, 'Name is required').max(150, 'Name must be at most 150 characters')

const parentField = z.number().int().positive()

const createBody = (level: Level) =>
  z.object({ name: nameField(level), is_active: z.boolean().default(true), parent_id: parentField.optional() })

const patchBody = (level: Level) =>
  z.object({ name: nameField(level).optional(), is_active: z.boolean().optional(), parent_id: parentField.nullable().optional() })

async function categoryExists(id: number) {
  const { rowCount } = await pool.query(`SELECT 1 FROM ticket_step_category WHERE id = $1 AND deleted_at IS NULL`, [id])
  return !!rowCount
}

/* ---------- TREE (semua, aktif dan tidak aktif; UI yang menyaring) ---------- */
ticketStepRouter.get(
  '/master-ticket/ticket-step/tree',
  wrap(async (_req, res) => {
    const [categories, items] = await Promise.all([
      pool.query(`SELECT ${RETURNING.category} FROM ticket_step_category WHERE deleted_at IS NULL ORDER BY name`),
      pool.query(`SELECT ${RETURNING.item} FROM ticket_step_item WHERE deleted_at IS NULL ORDER BY name`),
    ])
    res.json({ categories: categories.rows, items: items.rows })
  }),
)

/* ---------- IMPACT (berapa step yang ikut terhapus kalau item ini dihapus) ---------- */
ticketStepRouter.get(
  '/master-ticket/ticket-step/:level/:id/impact',
  wrap(async (req, res) => {
    const level = req.params.level as Level
    const exists = await pool.query(`SELECT 1 FROM ${TABLE[level]} WHERE id = $1 AND deleted_at IS NULL`, [req.params.id])
    if (!exists.rowCount) return res.status(404).json({ message: 'Item not found' })
    if (level === 'item') return res.json({ items: 0 })
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM ticket_step_item WHERE category_id = $1 AND deleted_at IS NULL`,
      [req.params.id],
    )
    res.json({ items: rows[0].n })
  }),
)

/* ---------- ADD ---------- */
ticketStepRouter.post(
  '/master-ticket/ticket-step/:level',
  canEdit,
  wrap(async (req, res) => {
    const level = req.params.level as Level
    const b = createBody(level).safeParse(req.body)
    if (!b.success) return res.status(400).json({ message: b.error.issues[0].message })
    try {
      if (level === 'category') {
        const { rows } = await pool.query(
          `INSERT INTO ticket_step_category (name, is_active, created_by) VALUES ($1, $2, $3)
           RETURNING ${RETURNING.category}`,
          [b.data.name, b.data.is_active, req.user!.id],
        )
        return res.status(201).json(rows[0])
      }

      if (!b.data.parent_id) return res.status(400).json({ message: 'Category is required' })
      if (!(await categoryExists(b.data.parent_id))) return res.status(400).json({ message: 'Category not found' })
      const { rows } = await pool.query(
        `INSERT INTO ticket_step_item (category_id, name, is_active, created_by) VALUES ($1, $2, $3, $4)
         RETURNING ${RETURNING.item}`,
        [b.data.parent_id, b.data.name, b.data.is_active, req.user!.id],
      )
      res.status(201).json(rows[0])
    } catch (e) {
      if (pgCode(e) === '23505') return res.status(409).json({ message: DUPLICATE[level] })
      throw e
    }
  }),
)

/* ---------- EDIT (partial: hanya field yang dikirim yang diubah) ---------- */
ticketStepRouter.patch(
  '/master-ticket/ticket-step/:level/:id',
  canEdit,
  wrap(async (req, res) => {
    const level = req.params.level as Level
    const b = patchBody(level).safeParse(req.body)
    if (!b.success) return res.status(400).json({ message: b.error.issues[0].message })

    const sets: string[] = []
    const params: unknown[] = []
    const add = (col: string, v: unknown) => {
      params.push(v)
      sets.push(`${col} = $${params.length}`)
    }
    if (b.data.name !== undefined) add('name', b.data.name)
    if (b.data.is_active !== undefined) add('is_active', b.data.is_active)
    if (level === 'item' && b.data.parent_id !== undefined) {
      // step selalu harus punya category
      if (b.data.parent_id === null) return res.status(400).json({ message: 'Category is required' })
      if (!(await categoryExists(b.data.parent_id))) return res.status(400).json({ message: 'Category not found' })
      add('category_id', b.data.parent_id)
    }
    if (sets.length === 0) return res.status(400).json({ message: 'Nothing to update' })

    params.push(req.params.id)
    try {
      const { rows } = await pool.query(
        `UPDATE ${TABLE[level]} SET ${sets.join(', ')}, updated_at = now()
         WHERE id = $${params.length} AND deleted_at IS NULL
         RETURNING ${RETURNING[level]}`,
        params,
      )
      if (!rows[0]) return res.status(404).json({ message: 'Item not found' })
      res.json(rows[0])
    } catch (e) {
      if (pgCode(e) === '23505') return res.status(409).json({ message: DUPLICATE[level] })
      throw e
    }
  }),
)

/* ---------- DELETE (soft delete) ---------- */
ticketStepRouter.delete(
  '/master-ticket/ticket-step/:level/:id',
  canEdit,
  wrap(async (req, res) => {
    const level = req.params.level as Level
    const uid = req.user!.id

    if (level === 'item') {
      const { rowCount } = await pool.query(
        `UPDATE ticket_step_item SET deleted_at = now(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL`,
        [req.params.id, uid],
      )
      if (!rowCount) return res.status(404).json({ message: 'Item not found' })
      return res.json({ ok: true })
    }

    // category: ikut menghapus semua step di bawahnya, dalam satu transaksi
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const cat = await client.query(
        `UPDATE ticket_step_category SET deleted_at = now(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL`,
        [req.params.id, uid],
      )
      if (!cat.rowCount) {
        await client.query('ROLLBACK')
        return res.status(404).json({ message: 'Item not found' })
      }
      await client.query(
        `UPDATE ticket_step_item SET deleted_at = now(), deleted_by = $2 WHERE category_id = $1 AND deleted_at IS NULL`,
        [req.params.id, uid],
      )
      await client.query('COMMIT')
      res.json({ ok: true })
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw e
    } finally {
      client.release()
    }
  }),
)