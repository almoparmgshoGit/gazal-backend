import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { AuthUser } from '../auth/auth-user.js';
import { Requires, RolesPolicy } from '../auth/roles.policy.js';
import { parseId } from '../common/schemas.js';
import {
  createServiceSchema,
  moveServicesSchema,
  providerServicesSchema,
  serviceListQuery,
  serviceProvidersSchema,
  updateServiceSchema,
  type CreateServiceInput,
  type MoveServicesInput,
  type ProviderServicesInput,
  type ServiceListQuery,
  type ServiceProvidersInput,
  type UpdateServiceInput,
} from './service-catalog.schemas.js';
import { ServiceCatalogService } from './service-catalog.service.js';

const WRITE_LIMIT = { default: { limit: 30, ttl: 60_000 } };

/** The services catalog (per category) and assignment of a service to providers. */
@Controller('admin/services')
@Can(RolesPolicy, 'admin')
export class ServiceCatalogController {
  constructor(private readonly catalog: ServiceCatalogService) {}

  @Requires('categories.view')
  @Get()
  list(@Query({ schema: serviceListQuery }) q: ServiceListQuery) {
    return this.catalog.list(q);
  }

  @Requires('categories.manage')
  @Throttle(WRITE_LIMIT)
  @Post()
  @HttpCode(201)
  create(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: createServiceSchema }) body: CreateServiceInput) {
    return this.catalog.create({ id: user.id, ip }, body);
  }

  /** Moves services to another category (or reports what a move would do, with dryRun). */
  @Requires('categories.manage')
  @Throttle(WRITE_LIMIT)
  @Post('move')
  @HttpCode(200)
  move(@CurrentUser() user: AuthUser, @Ip() ip: string, @Body({ schema: moveServicesSchema }) body: MoveServicesInput) {
    return this.catalog.move({ id: user.id, ip }, body);
  }

  @Requires('categories.view')
  @Get(':id')
  get(@Param('id') id: string) {
    return this.catalog.get(parseId(id));
  }

  @Requires('categories.manage')
  @Throttle(WRITE_LIMIT)
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string, @Body({ schema: updateServiceSchema }) body: UpdateServiceInput) {
    return this.catalog.update({ id: user.id, ip }, parseId(id), body);
  }

  /**
   * Hard-deletes a service with its provider assignments (204). One still
   * referenced elsewhere (a banner) answers 409 `service_in_use`: archive it instead.
   */
  @Requires('categories.manage')
  @Throttle(WRITE_LIMIT)
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Ip() ip: string, @Param('id') id: string) {
    await this.catalog.remove({ id: user.id, ip }, parseId(id));
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Put(':id/providers')
  serviceProviders(
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Body({ schema: serviceProvidersSchema }) body: ServiceProvidersInput,
  ) {
    return this.catalog.updateServiceProviders({ id: user.id, ip }, parseId(id), body);
  }
}

/**
 * A provider's services. Only `:id/services` here: the other admin/providers
 * routes live in AdminOpsController and AdminProviderMgmtController.
 */
@Controller('admin/providers')
@Can(RolesPolicy, 'admin')
export class ProviderServicesController {
  constructor(private readonly catalog: ServiceCatalogService) {}

  @Requires('providers.view')
  @Get(':id/services')
  list(@Param('id') id: string) {
    return this.catalog.providerServices(parseId(id));
  }

  @Requires('providers.manage')
  @Throttle(WRITE_LIMIT)
  @Put(':id/services')
  replace(
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Param('id') id: string,
    @Body({ schema: providerServicesSchema }) body: ProviderServicesInput,
  ) {
    return this.catalog.replaceProviderServices({ id: user.id, ip }, parseId(id), body);
  }
}
