FROM denoland/deno:alpine-2.5.6

WORKDIR /app

# Copy all source files
COPY . .

# Cache dependencies (follows import graph from main.ts)
# --reload needed because esm.sh mutated module content without version bump,
# causing lockfile integrity check failures
RUN deno cache --reload main.ts

# Build client-side scripts (esbuild bundling)
RUN deno task build

# Expose the port Deno.serve listens on
EXPOSE 8000

# Run the server with cron support
CMD ["deno", "task", "start"]
