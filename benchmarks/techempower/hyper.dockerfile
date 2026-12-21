FROM oven/bun:1.5.0

WORKDIR /usr/src/app

COPY package.json tsconfig.json ./
COPY src ./src

RUN bun install --production
RUN bun compile --production --trim --no-compile-autoload-dotenv --no-compile-autoload-bunfig src/app.ts --outfile /usr/src/app/hyper-tfb

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["/usr/src/app/hyper-tfb"]
