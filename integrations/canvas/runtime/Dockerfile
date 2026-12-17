FROM public.ecr.aws/docker/library/python:3.12-slim@sha256:a0f57064cbdcd6285fa45f51237ab0b35ea8ebaed06a1f5973e89e19dfb86704
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HOME=/app TZ=Asia/Shanghai JUBAO_LOG_DIR=/app/data/diagnostic-logs
RUN sed -i 's|http://deb.debian.org/debian-security|https://mirrors.tuna.tsinghua.edu.cn/debian-security|g;s|http://deb.debian.org/debian|https://mirrors.tuna.tsinghua.edu.cn/debian|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Retries=1 -o Acquire::https::Timeout=20 update -qq \
    && apt-get -o Acquire::Retries=1 -o Acquire::https::Timeout=20 install -y --no-install-recommends ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY runtime/requirements.lock.txt /tmp/canvas-requirements.txt
RUN pip install --only-binary=:all: --no-cache-dir -r /tmp/canvas-requirements.txt
RUN groupadd --gid 1001 canvas && useradd --uid 1001 --gid canvas --home-dir /app --no-create-home canvas
COPY --chown=canvas:canvas runtime-source/ /app/
COPY --chown=canvas:canvas runtime/runtime_entry.py runtime/test_runtime.py /app/
RUN mkdir -p /app/data /app/API /app/assets /app/output && chown -R canvas:canvas /app
USER canvas
EXPOSE 3000
CMD ["python", "runtime_entry.py"]
