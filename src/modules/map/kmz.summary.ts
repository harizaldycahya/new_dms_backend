import type { NextFunction, Request, RequestHandler, Response, Router } from 'express'
import { pool } from '../../db.js'

type Wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => void

/**
 * Data ringkasan peta untuk halaman Master Assets (semua dihitung dari data peta aktif):
 *
 *   GET /map/summary          -> status per Section (jumlah objek per tipe, panjang kabel, upload terakhir).
 *                                Section tanpa data tidak muncul. Roll-up ke Segment dan Project di frontend.
 *   GET /map/assets           -> Asset Inventory: satu baris per Point.
 *   GET /map/project-summary  -> Project Summary: satu baris per Project.
 */
export function registerMapSummary(router: Router, canEdit: RequestHandler, wrap: Wrap) {
  /* ---------- status per Section ---------- */
  router.get(
    '/map/summary',
    canEdit,
    wrap(async (_req, res) => {
      const { rows } = await pool.query(
        `SELECT f.section_pk::text AS section_pk,
                count(*) FILTER (WHERE f.geom_type = 'Point')::int      AS points,
                count(*) FILTER (WHERE f.geom_type = 'LineString')::int AS lines,
                count(*) FILTER (WHERE f.geom_type = 'Polygon')::int    AS polygons,
                (coalesce(sum(ST_Length(f.geom::geography)) FILTER (WHERE f.geom_type = 'LineString'), 0) / 1000.0)::float8 AS length_km,
                (array_agg(f.upload_pk::text ORDER BY u.uploaded_at DESC NULLS LAST))[1] AS upload_pk
           FROM map_features f
           JOIN sections x ON x.pk = f.section_pk AND x.deleted_at IS NULL
           JOIN segments s ON s.pk = x.segment_pk AND s.deleted_at IS NULL
           JOIN projects p ON p.pk = s.project_pk AND p.deleted_at IS NULL
           LEFT JOIN kmz_uploads u ON u.pk = f.upload_pk
          WHERE f.replaced_at IS NULL
          GROUP BY f.section_pk`,
      )

      const uploadPks = [...new Set(rows.map((r) => r.upload_pk as string | null).filter((v): v is string => !!v))]
      const uploads = new Map<string, { at: string; by: string | null }>()
      if (uploadPks.length > 0) {
        const { rows: ups } = await pool.query(
          `SELECT u.pk::text AS pk, u.uploaded_at, usr.username AS uploaded_by
             FROM kmz_uploads u
             LEFT JOIN users usr ON usr.id = u.uploaded_by
            WHERE u.pk = ANY($1::bigint[])`,
          [uploadPks],
        )
        for (const u of ups) uploads.set(u.pk, { at: new Date(u.uploaded_at).toISOString(), by: u.uploaded_by ?? null })
      }

      res.json({
        sections: rows.map((r) => {
          const up = r.upload_pk ? uploads.get(r.upload_pk) : undefined
          return {
            section_pk: r.section_pk as string,
            points: r.points as number,
            lines: r.lines as number,
            polygons: r.polygons as number,
            length_km: r.length_km as number,
            last_upload_at: up?.at ?? null,
            last_upload_by: up?.by ?? null,
          }
        }),
      })
    }),
  )

  /* ---------- Asset Inventory: satu baris per Point ---------- */
  router.get(
    '/map/assets',
    canEdit,
    wrap(async (_req, res) => {
      const { rows } = await pool.query(
        `SELECT f.pk::text                                               AS id,
                coalesce(nullif(btrim(f.name), ''), '(unnamed)')         AS name,
                coalesce(nullif(btrim(f.category), ''), 'Uncategorized') AS asset_type,
                coalesce(nullif(btrim(p.name), ''), p.project_id)        AS project,
                coalesce(nullif(btrim(s.name), ''), s.segment_id)        AS segment,
                coalesce(nullif(btrim(x.name), ''), x.section_id)        AS section,
                ST_Y(f.geom)::float8                                     AS latitude,
                ST_X(f.geom)::float8                                     AS longitude
           FROM map_features f
           JOIN sections x ON x.pk = f.section_pk AND x.deleted_at IS NULL
           JOIN segments s ON s.pk = x.segment_pk AND s.deleted_at IS NULL
           JOIN projects p ON p.pk = s.project_pk AND p.deleted_at IS NULL
          WHERE f.replaced_at IS NULL
            AND f.geom_type = 'Point'
          ORDER BY p.project_id, s.segment_id, x.section_id, f.name, f.pk`,
      )

      // KMZ belum menyimpan status aset, jadi semua titik yang aktif dianggap "Active"
      res.json(
        rows.map((r) => ({
          id: r.id as string,
          name: r.name as string,
          asset_type: r.asset_type as string,
          project: r.project as string,
          segment: r.segment as string,
          section: r.section as string,
          latitude: r.latitude as number,
          longitude: r.longitude as number,
          status: 'Active',
        })),
      )
    }),
  )

  /* ---------- Project Summary: satu baris per Project ---------- */
  router.get(
    '/map/project-summary',
    canEdit,
    wrap(async (_req, res) => {
      const { rows } = await pool.query(
        `WITH feat AS (
           SELECT s.project_pk, x.segment_pk, f.section_pk, f.geom_type,
                  CASE WHEN f.geom_type = 'LineString' THEN ST_Length(f.geom::geography) END AS len_m
             FROM map_features f
             JOIN sections x ON x.pk = f.section_pk AND x.deleted_at IS NULL
             JOIN segments s ON s.pk = x.segment_pk AND s.deleted_at IS NULL
             JOIN projects p ON p.pk = s.project_pk AND p.deleted_at IS NULL
            WHERE f.replaced_at IS NULL
         ),
         agg AS (
           SELECT project_pk,
                  count(DISTINCT segment_pk)::int                  AS segments,
                  count(DISTINCT section_pk)::int                  AS sections,
                  coalesce(sum(len_m), 0) / 1000.0                 AS cable_km,
                  count(*) FILTER (WHERE geom_type = 'Point')::int AS total_assets
             FROM feat
            GROUP BY project_pk
         )
         SELECT row_number() OVER (ORDER BY p.project_id)::int      AS no,
                coalesce(nullif(btrim(p.name), ''), p.project_id)   AS project_name,
                coalesce(a.segments, 0)                             AS segments,
                coalesce(a.sections, 0)                             AS sections,
                round(coalesce(a.cable_km, 0)::numeric, 2)::float8  AS cable_length_km,
                coalesce(a.total_assets, 0)                         AS total_assets
           FROM projects p
           LEFT JOIN agg a ON a.project_pk = p.pk
          WHERE p.deleted_at IS NULL
          ORDER BY p.project_id`,
      )

      res.json(
        rows.map((r) => ({
          no: r.no as number,
          project_name: r.project_name as string,
          segments: r.segments as number,
          sections: r.sections as number,
          cable_length_km: r.cable_length_km as number,
          total_assets: r.total_assets as number,
        })),
      )
    }),
  )
}