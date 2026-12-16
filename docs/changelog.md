# Changelog

## Unreleased

- Первичная документация: описаны архитектура, продуктовый контекст, пользовательские задачи, ценность и границы текущего учебного проекта.
- Добавлена страница штаба «ПроСервис» по `/index.html`. HTML и изображение хранятся в каталоге `project/public/` приложения Next.js, доступном также по ссылке `public/` в корне репозитория.
- Workflow `Deploy to Render` запускается при push в `main`. Ручной запуск доступен в GitHub Actions и через `gh workflow run deploy.yml --ref main`. Workflow отправляет SHA коммита в Render Deploy Hook из секрета `RENDER_DEPLOY_HOOK_URL`. После запуска с указанным SHA Render отключает собственный Auto-Deploy для сервиса. Результат сборки и выкладки доступен во вкладке Deploys сервиса Render.
