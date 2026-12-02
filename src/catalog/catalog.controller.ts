import { Controller, Get, Param, Query } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { pageQuery, type PageQuery, parseId } from '../common/schemas.js';
import { CategoriesService } from '../categories/categories.service.js';
import { CatalogService, listProvidersQuery, type ListProvidersQuery } from './catalog.service.js';

/** Browsing is open to guests (the app's guest mode); it only exposes approved providers' public fields. */
@Public()
@Controller()
export class CatalogController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly categoryList: CategoriesService,
  ) {}

  /** Visible categories in display order: `{ slug, name, description, icon }[]`. */
  @Get('categories')
  categories() {
    return this.categoryList.publicList();
  }

  @Get('providers')
  list(@Query({ schema: listProvidersQuery }) query: ListProvidersQuery) {
    return this.catalog.list(query);
  }

  @Get('providers/:id')
  details(@Param('id') id: string) {
    return this.catalog.details(parseId(id));
  }

  @Get('providers/:id/availability')
  availability(@Param('id') id: string) {
    return this.catalog.availability(parseId(id));
  }

  @Get('providers/:id/reviews')
  reviews(@Param('id') id: string, @Query({ schema: pageQuery }) query: PageQuery) {
    return this.catalog.reviews(parseId(id), query);
  }
}
