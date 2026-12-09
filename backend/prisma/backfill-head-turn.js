/* Ops utility: stamp requests that were already waiting at a Department Head
   step before sequential routing, so only the first head with an active
   account holds the step and the handoff clock starts (HEAD_HANDOFF_AFTER_HOURS).
   Run inside the backend container after the migration is applied:
     docker exec ams-backend-1 node /app/prisma/backfill-head-turn.js
   Idempotent: a request that already carries a head stamp is left alone. */
const { PrismaService } = require('/app/dist/prisma/prisma.module');
const { DepartmentHeadsService } = require('/app/dist/org/department-heads.service');
const { WorkflowService } = require('/app/dist/workflow/workflow.service');

(async () => {
  const prisma = new PrismaService();
  await prisma.$connect();
  const heads = new DepartmentHeadsService(prisma);
  // the backfill path reads the database and the head list only
  const workflow = new WorkflowService(prisma, null, null, null, undefined, heads);
  const stamped = await workflow.backfillHeadTurns();
  console.log('STAMPED:', stamped);
  await prisma.$disconnect();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
