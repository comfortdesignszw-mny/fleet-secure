import type { ExecutionContext } from 'hono';
import { createApp } from './server/app';
import {
  checkAndNotifyOverdueHires,
  checkAndNotifyChecklistAlerts,
  checkAndNotifyNightLogReminder,
  checkAndNotifyShiftReminders,
  checkAndNotifyVehicleServiceDues,
  checkAndNotifyPartsTrackingDues,
  purgeExpiredDashboardPhotos,
} from './server/notifications';
import type { AppEnv } from './server/types';

const app = createApp();

export default {
  async fetch(
    request: Request,
    env: AppEnv,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      if (!env?.DB) {
        return new Response(
          JSON.stringify({
            error: 'D1 database binding "DB" is not configured on this Worker.',
          }),
          {
            status: 503,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          }
        );
      }
      try {
        return await app.fetch(request, env, ctx);
      } catch (err) {
        console.error('Worker API fetch error:', err);
        return new Response(
          JSON.stringify({
            error: 'Server error while processing this request. Please try again.',
          }),
          {
            status: 500,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          }
        );
      }
    }

    if (env?.ASSETS) {
      try {
        return await env.ASSETS.fetch(request);
      } catch (err) {
        console.error('Worker ASSETS fetch error:', err);
        return new Response('Static asset service temporarily unavailable.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    }

    return new Response('Static assets binding "ASSETS" is not configured.', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },

  async scheduled(
    _controller: unknown,
    env: AppEnv,
    ctx: ExecutionContext
  ): Promise<void> {
    if (!env?.DB) return;
    ctx.waitUntil(
      Promise.allSettled([
        checkAndNotifyOverdueHires(env.DB, { env }),
        checkAndNotifyChecklistAlerts(env.DB, { env }),
        checkAndNotifyNightLogReminder(env.DB, { env }),
        checkAndNotifyShiftReminders(env.DB, { env }),
        checkAndNotifyVehicleServiceDues(env.DB, { env }),
        checkAndNotifyPartsTrackingDues(env.DB, { env }),
        purgeExpiredDashboardPhotos(env.DB),
      ])
    );
  },
};
