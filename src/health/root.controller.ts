import { Controller, Get, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

@Controller()
export class RootController {
  /** Browsers go to the console; API clients get a description of the service. */
  @Get()
  info(@Req() req: Request, @Res() res: Response) {
    if (req.accepts(['json', 'html']) === 'html') return res.redirect(302, '/app/');
    return res.json({
      name: 'bookclub-ops',
      description: 'Integrated operations core for a fictional subscription book-club company',
      endpoints: {
        console: 'GET /app/',
        health: 'GET /health',
        webhooks: 'POST /webhooks/stripe | /webhooks/reamaze | /webhooks/airys',
        auth: '/auth/*',
        workspace: 'GET /metrics, /incidents, /tickets, /causes (signed in)',
        admin: '/admin/* (x-admin-key header)',
      },
    });
  }
}
