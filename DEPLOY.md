# DEPLOY.md

## Deploying Opencode

### Prerequisites
1. **Docker** and **Docker Compose** installed on your machine.
2. **Node.js** and **Python** installed.
3. **Git** (optional) for cloning the repository.

### Steps to Deploy

1. **Clone the Repository (Optional)**
   ```sh
   git clone https://github.com/your-repo/opencode.git
   cd opencode
   ```

2. **Configure Environment Variables**
   - Create a `.env` file in the root directory.
   - Add the following environment variables:
     ```env
     PORT=7437
     HOST=0.0.0.0
     OPENTUI_CACHE_DIR=/data/cache
     DB_SQLITE_DIR=/data/db
     DB_DRIVER=sqlite
     DB_URL=
     DB_HOST=127.0.0.1
     DB_PORT=
     DB_NAME=opentui
     DB_USER=
     DB_PASSWORD=
     DB_SSL=false
     EMAIL_HOST=
     EMAIL_PORT=587
     EMAIL_SECURE=false
     EMAIL_USER=
     EMAIL_PASSWORD=
     EMAIL_FROM=
     OPENTUI_AGENT=open
     OPEN_CLI_PATH=
     ```

3. **Build and Run with Docker**
   - Build the Docker image:
     ```sh
     docker build -t opentui:test .
     ```
   - Run the Docker container:
     ```sh
     docker compose up -d --build
     ```

4. **Access the Application**
   - Open your web browser and navigate to `http://localhost:7437`.

### Notes
- Ensure Docker is running and accessible.
- Adjust the `PORT` in `.env` if you need to use a different port.
- The `workspace-ui` directory is mounted as a volume for persistent storage.
- For production environments, consider using a proper reverse proxy and SSL termination.