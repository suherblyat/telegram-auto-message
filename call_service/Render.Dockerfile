FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
RUN pip install 'telethon==1.45.0'
RUN useradd --create-home runner
COPY call_service/render_archive.py ./render_archive.py
RUN python -m py_compile render_archive.py
USER runner
CMD ["python", "render_archive.py"]
