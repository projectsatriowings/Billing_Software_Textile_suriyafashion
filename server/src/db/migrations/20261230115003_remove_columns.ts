export const version = '20261230115003';

export const description = 'Remove columns';

export const statements = [
  'ALTER TABLE items DROP COLUMN IF EXISTS migration_test_column',
  'ALTER TABLE items DROP COLUMN IF EXISTS product_materials',
  'ALTER TABLE items DROP COLUMN IF EXISTS material',
];
