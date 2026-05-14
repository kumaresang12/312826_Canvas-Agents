FROM public.ecr.aws/lambda/python:3.12 AS builder
COPY requirements.txt /tmp/requirements.txt
RUN pip install --upgrade pip && pip install --no-cache-dir -r /tmp/requirements.txt -t /packages

FROM public.ecr.aws/lambda/python:3.12
COPY --from=builder /packages ${LAMBDA_TASK_ROOT}/
COPY . ${LAMBDA_TASK_ROOT}/
CMD ["server.handler"]
