import { parseContract } from '@localqa/contracts';
import type { Member } from '@localqa/contracts';
import { StorageError } from '@localqa/storage';
import { requireAuth, requireAdmin } from '../auth.js';
import { ApiError } from '../errors.js';
import { parsePagination, paginate, type Router } from '../router.js';
import type { RequestContext } from '../types.js';

export function registerProjectRoutes(router: Router): void {
  // GET /api/v1/projects
  router.get('/api/v1/projects', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const projects = await ctx.api.projectRepo.list(ctx.actor!);
    const { limit, offset } = parsePagination(ctx.query);
    const page = paginate(projects, limit, offset);

    ctx.res.statusCode = 200;
    return parseContract('ProjectPage', page);
  });

  // POST /api/v1/projects
  router.post('/api/v1/projects', async (ctx: RequestContext) => {
    await requireAdmin(ctx);
    const input = parseContract('ProjectCreate', ctx.body);
    const created = await ctx.api.projectRepo.create(ctx.actor!, input);

    ctx.res.statusCode = 201;
    return parseContract('Project', created);
  });

  // GET /api/v1/projects/{projectId}
  router.get('/api/v1/projects/{projectId}', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const project = await ctx.api.projectRepo.get(
      ctx.actor!,
      ctx.params.projectId!,
    );

    ctx.res.statusCode = 200;
    return parseContract('Project', project);
  });

  // PATCH /api/v1/projects/{projectId}
  router.patch('/api/v1/projects/{projectId}', async (ctx: RequestContext) => {
    await requireAuth(ctx);
    const input = parseContract('ProjectPatch', ctx.body);
    const updated = await ctx.api.projectRepo.update(
      ctx.actor!,
      ctx.params.projectId!,
      input,
    );

    ctx.res.statusCode = 200;
    return parseContract('Project', updated);
  });

  // GET /api/v1/projects/{projectId}/deletion-preview
  // Platform admin only; shows what a delete would do without changing data.
  router.get(
    '/api/v1/projects/{projectId}/deletion-preview',
    async (ctx: RequestContext) => {
      await requireAdmin(ctx);
      const preview = await ctx.api.projectRepo.deletionPreview(
        ctx.actor!,
        ctx.params.projectId!,
      );
      ctx.res.statusCode = 200;
      ctx.res.setHeader('Cache-Control', 'no-store');
      return parseContract('ProjectDeletionPreview', preview);
    },
  );

  // DELETE /api/v1/projects/{projectId}
  // Platform admin only. Empty projects are physically deleted; non-empty
  // projects are soft-deleted and hidden, with schedules disabled and API keys
  // revoked. The database revalidates name/version and active runs under a row
  // lock.
  router.delete('/api/v1/projects/{projectId}', async (ctx: RequestContext) => {
    await requireAdmin(ctx);
    const id = ctx.params.projectId!;
    const body = ctx.body;
    const valid =
      /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(id) &&
      body !== null &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).length === 2 &&
      'expectedVersion' in body &&
      'confirmName' in body &&
      Number.isSafeInteger(body.expectedVersion) &&
      Number(body.expectedVersion) > 0 &&
      typeof body.confirmName === 'string' &&
      body.confirmName.length > 0 &&
      body.confirmName.length <= 120;
    if (!valid)
      throw new ApiError(
        'VALIDATION_ERROR',
        'Invalid project deletion confirmation',
        422,
      );
    await ctx.api.projectRepo.delete(ctx.actor!, id, {
      expectedVersion: (body as { expectedVersion: number }).expectedVersion,
      confirmName: (body as { confirmName: string }).confirmName,
    });
    ctx.res.statusCode = 204;
    ctx.res.end();
  });

  // GET /api/v1/projects/{projectId}/members
  router.get(
    '/api/v1/projects/{projectId}/members',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const projectId = ctx.params.projectId!;

      const members = await ctx.api.db.actor(ctx.actor!, async (client) => {
        // First verify project exists and is readable under RLS
        const exists = (
          await client.query('SELECT 1 FROM projects WHERE id = $1', [
            projectId,
          ])
        ).rowCount;
        if (!exists) throw new StorageError('NOT_FOUND');

        const rows = await client.query<{
          userId: string;
          role: Member['role'];
          displayName: string;
          email: string;
        }>(
          `SELECT user_id AS "userId", role, display_name AS "displayName", email
           FROM project_member_directory($1)
           ORDER BY user_id`,
          [projectId],
        );

        return rows.rows.map((r) =>
          parseContract('Member', {
            userId: r.userId,
            role: r.role,
            displayName: r.displayName,
            email: r.email,
          }),
        );
      });

      const { limit, offset } = parsePagination(ctx.query);
      const page = paginate(members, limit, offset);

      ctx.res.statusCode = 200;
      return parseContract('MemberPage', page);
    },
  );

  // PUT /api/v1/projects/{projectId}/members
  router.put(
    '/api/v1/projects/{projectId}/members',
    async (ctx: RequestContext) => {
      await requireAuth(ctx);
      const projectId = ctx.params.projectId!;
      const input = parseContract('MemberUpdate', ctx.body);

      await ctx.api.projectRepo.replaceMembers(ctx.actor!, projectId, input);
      const updatedProject = await ctx.api.projectRepo.get(
        ctx.actor!,
        projectId,
      );

      ctx.res.statusCode = 200;
      return parseContract('Project', updatedProject);
    },
  );
}
