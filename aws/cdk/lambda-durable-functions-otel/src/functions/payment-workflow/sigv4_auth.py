import botocore.session
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from requests import PreparedRequest
from requests.auth import AuthBase


class SigV4RequestsAuth(AuthBase):
    """Signs each request with SigV4, as the CloudWatch OTLP endpoint requires."""

    def __init__(self, service: str, region: str):
        credentials = botocore.session.get_session().get_credentials()
        if credentials is None:
            raise RuntimeError("No AWS credentials to sign OTLP requests with")
        self._credentials = credentials
        self._service = service
        self._region = region

    def __call__(self, r: PreparedRequest) -> PreparedRequest:
        aws_request = AWSRequest(
            method=r.method,
            url=r.url,
            data=r.body,
            headers={"Content-Type": r.headers["Content-Type"]},
        )
        SigV4Auth(
            self._credentials.get_frozen_credentials(), self._service, self._region
        ).add_auth(aws_request)
        r.headers.update(aws_request.headers)
        return r
