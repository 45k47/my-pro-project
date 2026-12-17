import { Prisma, PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function createCatalog(db: Prisma.TransactionClient) {
  // --- Услуги (пример: салон. Переоденьте под свой проект — поменяйте этот список.) ---
  const serviceData = [
    { name: "Маникюр", description: "Классический маникюр с покрытием", priceRub: 1800, durationMin: 90 },
    { name: "Педикюр", description: "Аппаратный педикюр", priceRub: 2400, durationMin: 90 },
    { name: "Женская стрижка", description: "Стрижка любой длины", priceRub: 2200, durationMin: 60 },
    { name: "Мужская стрижка", description: "Стрижка и укладка", priceRub: 1500, durationMin: 45 },
    { name: "Окрашивание", description: "Окрашивание в один тон", priceRub: 4500, durationMin: 150 },
    { name: "Солярий", description: "Сеанс вертикального солярия", priceRub: 700, durationMin: 30 },
  ];
  const services = await Promise.all(serviceData.map((data) => db.service.create({ data })));
  const service = (name: string) => services.find((s) => s.name === name)!;

  // --- Мастера ---
  const anna = await db.master.create({ data: { name: "Анна", specialty: "Ногтевой сервис" } });
  const marina = await db.master.create({ data: { name: "Марина", specialty: "Парикмахер-стилист" } });
  const oleg = await db.master.create({ data: { name: "Олег", specialty: "Барбер" } });
  const masters = [anna, marina, oleg];

  // --- Кто какие услуги делает ---
  await db.masterService.createMany({
    data: [
      { masterId: anna.id, serviceId: service("Маникюр").id },
      { masterId: anna.id, serviceId: service("Педикюр").id },
      { masterId: anna.id, serviceId: service("Солярий").id },
      { masterId: marina.id, serviceId: service("Женская стрижка").id },
      { masterId: marina.id, serviceId: service("Окрашивание").id },
      { masterId: marina.id, serviceId: service("Солярий").id },
      { masterId: oleg.id, serviceId: service("Мужская стрижка").id },
    ],
  });

  // --- График: пн (1) – сб (6), 10:00–20:00 для всех мастеров ---
  await db.workingHour.createMany({
    data: masters.flatMap((m) =>
      [1, 2, 3, 4, 5, 6].map((weekday) => ({
        masterId: m.id,
        weekday,
        startMin: 10 * 60,
        endMin: 20 * 60,
      }))
    ),
  });

  return { services, masters, anna, manicure: service("Маникюр") };
}

async function seedEmptyCatalog() {
  const added = await prisma.$transaction(async (db) => {
    // Prevent concurrent app starts from both seeing an empty catalog.
    await db.$executeRaw`LOCK TABLE "Service", "Master" IN SHARE ROW EXCLUSIVE MODE`;
    if (await db.service.count() || await db.master.count()) return false;
    await createCatalog(db);
    return true;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30_000 });

  console.log(added ? "Начальный каталог добавлен." : "Начальный каталог уже заполнен.");
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--if-empty") {
    await seedEmptyCatalog();
    return;
  }
  if (args.length) throw new Error("Неизвестные аргументы заполнения каталога.");

  // Полное пересоздание демо-данных при локальном запуске db:seed.
  await prisma.booking.deleteMany();
  await prisma.workingHour.deleteMany();
  await prisma.masterService.deleteMany();
  await prisma.service.deleteMany();
  await prisma.master.deleteMany();

  const { services, masters, anna, manicure } = await prisma.$transaction(createCatalog);

  // --- Демо-запись на завтра 12:00 ---
  const start = new Date();
  start.setDate(start.getDate() + 1);
  start.setHours(12, 0, 0, 0);
  await prisma.booking.create({
    data: {
      masterId: anna.id,
      serviceId: manicure.id,
      startAt: start,
      endAt: new Date(start.getTime() + manicure.durationMin * 60_000),
      clientName: "Демо-клиент",
      clientPhone: "+7 900 000-00-00",
      comment: "Пример записи из seed",
    },
  });

  console.log(`Seed готов: услуг — ${services.length}, мастеров — ${masters.length}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
