// Email sign-up with and without onboarding answers. The database is replaced
// with an in-memory fake, so no account or profile is ever written. The only
// real write is a 60-second "email verified" marker for a reserved .invalid
// address, which sign-up itself deletes.
// Run: node --use-system-ca --import tsx scripts/test_register_account.ts
import "dotenv/config";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

// Load the app modules through one loader so the fakes below replace the same
// Prisma client that the sign-up code uses.
const load = createRequire(path.join(process.cwd(), "scripts", "loader.js"));
const prisma = load("../config/prisma").default;
const { redis } = load("../config/redis");
const { registerUser, Loginuser } = load("../modules/auth/auth_service");
const { RegisterSchema } = load("../modules/auth/auth_types");

const email = "fixture-register@example.invalid";
const verifiedKey = `verified:${email}`;
const answers = {
  workingToward: "BUILD_MUSCLE",
  name: "Fixture",
  age: 30,
  gender: "FEMALE",
  experience: "BEGINNER",
  daysPerWeek: "DAYS_3",
  workoutDuration: "MIN_30",
  trainingLocation: "HOME",
  equipment: ["DUMBBELLS"],
  activityLevel: "MODERATE",
  sleepDuration: "HOURS_7_TO_8",
  eatingStyle: "VEGETARIAN",
};

async function main() {
  assert.ok(process.env.JWT_ACCESS_SECRET, "JWT_ACCESS_SECRET is required");

  // From the login page the app sends no answers; that must be accepted.
  const bare = RegisterSchema.safeParse({ email, password: "longpassword" });
  assert.equal(bare.success, true, JSON.stringify(bare.error?.flatten()));
  // Answers that are sent are still checked in full.
  assert.equal(
    RegisterSchema.safeParse({
      email,
      password: "longpassword",
      onboarding: { name: "Only a name" },
    }).success,
    false,
  );

  const originalFind = prisma.user.findUnique;
  const originalTransaction = prisma.$transaction;
  const profiles: unknown[] = [];
  let lookups = 0;
  let transactions = 0;
  prisma.user.findUnique = async () => {
    lookups++;
    return null;
  };
  prisma.$transaction = async (run: (tx: unknown) => Promise<unknown>) => {
    transactions++;
    return run({
      user: {
        create: async () => ({ id: "fixture-user", email, isVerified: true }),
      },
      onboarding: {
        create: async ({ data }: { data: object }) => {
          profiles.push(data);
          return { id: "fixture-profile", ...data };
        },
      },
    });
  };

  try {
    // Safety first: prove both database fakes are the ones sign-up uses, so
    // this test can never create a real account or profile.
    await assert.rejects(
      Loginuser({ email, password: "longpassword" }),
      /Invalid email or password/,
    );
    assert.equal(lookups, 1, "user lookup fake is not in use; stopping");
    await prisma.$transaction(async () => null);
    assert.equal(transactions, 1, "transaction fake is not in use; stopping");
    transactions = 0;

    await redis.set(verifiedKey, "true", { ex: 60 });
    const account = await registerUser(bare.data!);
    assert.equal(transactions, 1);
    assert.equal(account.user.id, "fixture-user");
    assert.ok(account.tokens.accessToken && account.tokens.refreshToken);
    // No profile yet, so the app opens onboarding next.
    assert.equal(account.onboarding, null);
    assert.equal(profiles.length, 0);

    const parsed = RegisterSchema.safeParse({
      email,
      password: "longpassword",
      onboarding: answers,
    });
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.flatten()));
    await redis.set(verifiedKey, "true", { ex: 60 });
    const withAnswers = await registerUser(parsed.data!);
    // Signing up at the end of onboarding still saves the answers at once.
    assert.equal(profiles.length, 1);
    assert.equal(withAnswers.onboarding?.name, "Fixture");
    console.log("Register: sign-up with and without onboarding answers passed.");
  } finally {
    prisma.user.findUnique = originalFind;
    prisma.$transaction = originalTransaction;
    await redis.del(verifiedKey);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
