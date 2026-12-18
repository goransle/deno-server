FROM denoland/deno:alpine-2.1.4

WORKDIR /app

# Copy dependency files first for better layer caching
COPY deno.jsonc deno.lock ./

# Cache dependencies
RUN deno cache main.ts

# Copy the rest of the application
COPY . .

# Build client-side scripts (esbuild bundling)
RUN deno task build

# Expose the port Deno.serve listens on
EXPOSE 8000

# Run the server with cron support
CMD ["deno", "task", "start"]
