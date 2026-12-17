import { Controller, Get } from '@nestjs/common';

@Controller()
export class RootController {
  @Get()
  info() {
    return {
      name: 'bookclub-ops',
      description: 'Integrated operations core for a fictional subscription book-club company',
      endpoints: {
        health: 'GET /health',
        stripeWebhook: 'POST /webhooks/stripe',
        admin: '/admin/* (x-admin-key header)',
      },
    };
  }
}
