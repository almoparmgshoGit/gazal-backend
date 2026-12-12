import { Controller, Get, Query, Res } from '@nestjs/common';
import { Can } from '@nestjs/authorization';
import type { Response } from 'express';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { ReportsService } from './reports.service.js';
import { reportsExportQuery, reportsQuery, type ReportsExportQuery, type ReportsQuery } from './reports.util.js';

/** Reports (sales, bookings, revenue, provider dues) and their CSV export. Read-only. */
@Controller('admin/reports')
@Can(RolesPolicy, 'admin')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Requires('finance.view')
  @Get()
  report(@Query({ schema: reportsQuery }) q: ReportsQuery) {
    return this.reports.report(q);
  }

  @Requires('finance.view')
  @Get('export')
  async export(@Query({ schema: reportsExportQuery }) q: ReportsExportQuery, @Res({ passthrough: true }) res: Response) {
    const { filename, csv } = await this.reports.exportCsv(q);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return csv;
  }
}
