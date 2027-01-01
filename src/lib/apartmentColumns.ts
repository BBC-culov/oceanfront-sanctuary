// Columns of an apartment the app may read directly. The owner of an apartment is
// not among them: it is read through the `list_apartment_owners` database function.
export const APARTMENT_COLUMNS =
  "id, slug, name, tagline, description, category, price_per_night, guests, bedrooms, bathrooms, sqm, services, images, videos, address, map_query, is_active, check_in_time, check_out_time, display_order, is_featured, created_at, updated_at" as const;
