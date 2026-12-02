import { Body, Controller, Delete, Get, HttpCode, Ip, NotFoundException, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { parseId } from '../common/schemas.js';
import {
  adminCityListQuery,
  bulkCitiesSchema,
  countryCodeSchema,
  createCitySchema,
  createCountrySchema,
  updateCitySchema,
  updateCountrySchema,
  type AdminCityListQuery,
  type BulkCitiesInput,
  type CreateCityInput,
  type CreateCountryInput,
  type UpdateCityInput,
  type UpdateCountryInput,
} from './locations.schemas.js';
import { LocationsService } from './locations.service.js';

const WRITE_LIMIT = { default: { limit: 60, ttl: 60_000 } };

function parseCode(raw: string) {
  const parsed = countryCodeSchema.safeParse(raw);
  if (!parsed.success) throw new NotFoundException('Country not found');
  return parsed.data;
}

/** Dashboard: countries (which phone numbers may sign in) and the cities the app offers. */
@Controller('admin/locations')
@Can(RolesPolicy, 'admin')
export class AdminLocationsController {
  constructor(private readonly locations: LocationsService) {}

  @Get('countries')
  @Requires('locations.view')
  countries() {
    return this.locations.adminCountries();
  }

  @Post('countries')
  @Requires('locations.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(201)
  createCountry(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: createCountrySchema }) body: CreateCountryInput) {
    return this.locations.createCountry({ id: user.id, ip }, body);
  }

  @Patch('countries/:code')
  @Requires('locations.manage')
  @Throttle(WRITE_LIMIT)
  updateCountry(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('code') code: string, @Body({ schema: updateCountrySchema }) body: UpdateCountryInput) {
    return this.locations.updateCountry({ id: user.id, ip }, parseCode(code), body);
  }

  @Delete('countries/:code')
  @Requires('locations.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(204)
  async removeCountry(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('code') code: string) {
    await this.locations.removeCountry({ id: user.id, ip }, parseCode(code));
  }

  @Get('cities')
  @Requires('locations.view')
  cities(@Query({ schema: adminCityListQuery }) q: AdminCityListQuery) {
    return this.locations.adminCities(q);
  }

  @Post('cities')
  @Requires('locations.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(201)
  createCity(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: createCitySchema }) body: CreateCityInput) {
    return this.locations.createCity({ id: user.id, ip }, body);
  }

  /** Declared before `cities/:id`. */
  @Post('cities/bulk')
  @Requires('locations.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(201)
  bulkCities(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: bulkCitiesSchema }) body: BulkCitiesInput) {
    return this.locations.bulkCreateCities({ id: user.id, ip }, body);
  }

  @Patch('cities/:id')
  @Requires('locations.manage')
  @Throttle(WRITE_LIMIT)
  updateCity(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: updateCitySchema }) body: UpdateCityInput) {
    return this.locations.updateCity({ id: user.id, ip }, parseId(id), body);
  }

  @Delete('cities/:id')
  @Requires('locations.manage')
  @Throttle(WRITE_LIMIT)
  @HttpCode(204)
  async removeCity(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    await this.locations.removeCity({ id: user.id, ip }, parseId(id));
  }
}

/** The app: active countries (phone picker) and cities (city picker). Same answer for everyone, cacheable. */
@Public()
@Controller('locations')
export class LocationsController {
  constructor(private readonly locations: LocationsService) {}

  @Get()
  list(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.removeHeader('Pragma');
    return this.locations.publicList();
  }
}
