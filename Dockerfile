FROM debian:bookworm-slim

# Install Node.js from Debian's built-in package repo
# Everything happens INSIDE the container during build
RUN apt-get update && \
    apt-get install -y --no-install-recommends nodejs && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy application files
COPY server.js .
COPY public/ ./public/

# Create persistent directories
RUN mkdir -p /app/uploads /app/data

EXPOSE 3000

CMD ["node", "server.js"]
