// scripts/seed-users.ts
// Creates two test users and adds them to their organizations.
// Run with: npm run seed:users
//
// Users created:
//   alice@brightline.com   / pass: Brightline123!   role: admin
//   bob@cedar-ridge.com    / pass: CedarRidge123!   role: admin

import { execSync } from "child_process";

const BASE_URL = "https://learn-mcp-step-13.husnainahmed.workers.dev";
const D1_ID = "b4bed6e4-15a5-4f13-8c4b-dcade90b49bc";

const ORG_IDS: Record<string, string> = {
  brightline:    "b1900000-0000-4000-8000-000000000001",
  "cedar-ridge": "ced9e000-0000-4000-8000-000000000002",
};

const USERS = [
  { name: "Alice",  email: "alice@brightline.com",  password: "Brightline123!", org: "brightline"   },
  { name: "Bob",    email: "bob@cedar-ridge.com",   password: "CedarRidge123!", org: "cedar-ridge"  },
];

async function signUp(name: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Origin": BASE_URL,
    },
    body: JSON.stringify({ name, email, password }),
  });

  const body = await res.json() as { user?: { id: string }; error?: string };

  if (!res.ok) {
    if (res.status === 422 || (body.error && String(body.error).toLowerCase().includes("exist"))) {
      // User already exists — look up their ID in D1
      console.log(`  ${email} already exists, looking up ID…`);
      const result = JSON.parse(
        execSync(
          `npx cf d1 query ${D1_ID} --sql "SELECT id FROM user WHERE email = '${email}'"`,
          { encoding: "utf8" },
        ),
      ) as Array<{ results: Array<{ id: string }> }>;
      const id = result[0]?.results[0]?.id;
      if (!id) throw new Error(`Could not find user ID for ${email}`);
      return id;
    }
    throw new Error(`Sign-up failed for ${email}: ${JSON.stringify(body)}`);
  }

  const id = body.user?.id;
  if (!id) throw new Error(`No user ID in sign-up response for ${email}`);
  return id;
}

function d1Query(sql: string): void {
  const flat = sql.replace(/\s+/g, " ").trim();
  execSync(`npx cf d1 query ${D1_ID} --sql ${JSON.stringify(flat)}`, {
    encoding: "utf8",
    stdio: "inherit",
  });
}

// Ensure the two organizations exist in D1 (Better Auth's org table).
// The org IDs must match what is already in the Neon business tables.
const ORGS = [
  { id: "b1900000-0000-4000-8000-000000000001", name: "Brightline Distribution", slug: "brightline" },
  { id: "ced9e000-0000-4000-8000-000000000002", name: "Cedar Ridge Traders",     slug: "cedar-ridge" },
];

console.log("Creating organizations in D1…");
for (const org of ORGS) {
  d1Query(
    `INSERT INTO organization (id, name, slug, createdAt)
     VALUES ('${org.id}', '${org.name}', '${org.slug}', '${new Date().toISOString()}')
     ON CONFLICT (id) DO NOTHING`,
  );
  console.log(`  ${org.slug} (${org.id}) — done`);
}

for (const u of USERS) {
  console.log(`\nSigning up ${u.email}…`);
  const userId = await signUp(u.name, u.email, u.password);
  console.log(`  user ID: ${userId}`);

  const orgId = ORG_IDS[u.org];
  const memberId = crypto.randomUUID();

  console.log(`  Adding to ${u.org} (${orgId}) as admin…`);
  d1Query(
    `INSERT INTO member (id, organizationId, userId, role, createdAt)
     SELECT '${memberId}', '${orgId}', '${userId}', 'admin', '${new Date().toISOString()}'
     WHERE NOT EXISTS (SELECT 1 FROM member WHERE organizationId='${orgId}' AND userId='${userId}')`,
  );

  console.log(`  Done.`);
}

console.log("\nAll users seeded:");
console.log("  alice@brightline.com  /  Brightline123!");
console.log("  bob@cedar-ridge.com   /  CedarRidge123!");
