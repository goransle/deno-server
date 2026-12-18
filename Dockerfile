FROM denoland/deno:alpine-2.5.6

WORKDIR /app

# Copy all source files
COPY . .

# Cache dependencies (follows import graph from main.ts)
RUN deno cache main.ts

# Build client-side scripts (esbuild bundling)
RUN deno task build

# Expose the port Deno.serve listens on
EXPOSE 8000

# Run the server with cron support
CMD ["deno", "task", "start"]
