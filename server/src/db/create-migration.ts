import fs from 'node:fs';
import path from 'node:path';

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function toSnakeCase(input: string): string {
  return input
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function toDescription(snake: string): string {
  const words = snake.split('_').filter(Boolean);
  if (words.length === 0) return '';
  return words[0].charAt(0).toUpperCase() + words[0].slice(1) + (words.length > 1 ? ' ' + words.slice(1).join(' ') : '');
}

function main() {
  const rawName = process.argv.slice(2).join(' ').trim();
  if (!rawName) {
    console.error('Error: Migration name is required. Example: npm run migration:create -- remove_columns');
    process.exit(1);
  }

  const slug = toSnakeCase(rawName);
  if (!slug || !/^[a-z][a-z0-9_]*$/.test(slug)) {
    console.error(`Error: Invalid migration name "${rawName}". Use letters, numbers, spaces, or underscores (must start with a letter).`);
    process.exit(1);
  }

  const migrationsDir = path.resolve(process.cwd(), 'server', 'src', 'db', 'migrations');
  fs.mkdirSync(migrationsDir, { recursive: true });

  const existingFiles = fs.readdirSync(migrationsDir);
  const existingVersions = new Set(
    existingFiles
      .map((f) => f.match(/^(\d{14})_/)?.[1])
      .filter((v): v is string => Boolean(v)),
  );

  const now = new Date();
  let version = formatTimestamp(now);
  while (existingVersions.has(version) || fs.existsSync(path.join(migrationsDir, `${version}_${slug}.ts`))) {
    now.setSeconds(now.getSeconds() + 1);
    version = formatTimestamp(now);
  }

  const fileName = `${version}_${slug}.ts`;
  const filePath = path.join(migrationsDir, fileName);
  if (fs.existsSync(filePath)) {
    console.error(`Error: Migration file already exists: ${filePath}`);
    process.exit(1);
  }

  const description = toDescription(slug);
  const content = `export const version = '${version}';

export const description = '${description}';

export const statements = [
  // Add SQL statements here
];
`;

  fs.writeFileSync(filePath, content, 'utf8');
  console.log(`Created migration: ${filePath}`);
}

main();
