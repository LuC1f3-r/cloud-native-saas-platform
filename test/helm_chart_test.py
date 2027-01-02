"""Verify the actual Helm-rendered manifests without connecting to a cluster."""
import json
import subprocess
import unittest
from pathlib import Path

import yaml

CHART = Path(__file__).resolve().parents[1] / "deploy/helm/slotline"
SQS = [
    "--set", "queue.transport=sqs",
    "--set-string", "queue.url=https://sqs.eu-west-1.amazonaws.com/123456789012/booking-events",
    "--set-string", "queue.region=eu-west-1",
]
ALB = [
    "--set", "ingress.enabled=true",
    "--set-string", "ingress.host=booking.example.com",
    "--set-string", "ingress.certificateArn=arn:aws:acm:eu-west-1:123456789012:certificate/example",
]


def render(*args, namespace="slotline"):
    return subprocess.run(
        ["helm", "template", "slotline", str(CHART), "--namespace", namespace, *args],
        capture_output=True, text=True, check=False,
    )


def manifest(*args):
    result = render(*args)
    if result.returncode:
        raise AssertionError(result.stderr)
    return { (obj["kind"], obj["metadata"]["name"]): obj
             for obj in yaml.safe_load_all(result.stdout) if obj }


class ChartTest(unittest.TestCase):
    def pod(self, docs, role):
        return docs[("Deployment", f"slotline-{role}")]["spec"]["template"]["spec"]

    def env(self, pod):
        return {e["name"]: e for e in pod["containers"][0]["env"]}

    def test_local_separation(self):
        docs = manifest()
        self.assertEqual(len(docs), 8)
        self.assertFalse(any(kind in ("Ingress", "Secret") for kind, _ in docs))
        for role in ("api", "publisher", "worker"):
            p = self.pod(docs, role)
            c = p["containers"][0]
            service_account = "slotline-api" if role == "api" else f"booking-{role}"
            self.assertEqual(p["serviceAccountName"], service_account)
            self.assertIn(("ServiceAccount", service_account), docs)
            self.assertFalse(p["automountServiceAccountToken"])
            self.assertFalse(docs[("ServiceAccount", service_account)]["automountServiceAccountToken"])
            self.assertTrue(p["securityContext"]["runAsNonRoot"])
            self.assertTrue(c["securityContext"]["readOnlyRootFilesystem"])
            self.assertFalse(c["securityContext"]["allowPrivilegeEscalation"])
            self.assertEqual(c["securityContext"]["capabilities"]["drop"], ["ALL"])
            env = self.env(p)
            self.assertEqual(env["DATABASE_URL"]["valueFrom"]["secretKeyRef"]["name"], f"booking-{role}-db")
            if role == "api":
                self.assertEqual(set(env), {"DATABASE_URL", "REDIS_URL", "TENANT_API_KEYS", "PORT"})
                self.assertEqual(c["command"], ["node", "dist/src/server.js"])
                self.assertEqual(c["readinessProbe"]["httpGet"]["path"], "/health/ready")
                self.assertEqual(c["livenessProbe"]["httpGet"]["path"], "/health/live")
            else:
                self.assertEqual(set(env), {"DATABASE_URL"})
                self.assertEqual(c["command"], ["node", "dist/src/event-process.js", role])
                self.assertGreaterEqual(p["terminationGracePeriodSeconds"], 45)
                self.assertNotIn("livenessProbe", c)
        service = docs[("Service", "slotline-api")]["spec"]
        self.assertEqual(service["type"], "ClusterIP")
        api_labels = docs[("Deployment", "slotline-api")]["spec"]["template"]["metadata"]["labels"]
        self.assertEqual(service["selector"], api_labels)
        job = docs[("Job", "slotline-migrate")]
        self.assertEqual(job["metadata"]["annotations"]["helm.sh/hook"], "pre-install,pre-upgrade")
        self.assertIn("hook-succeeded", job["metadata"]["annotations"]["helm.sh/hook-delete-policy"])
        p = job["spec"]["template"]["spec"]
        self.assertEqual(set(self.env(p)), {"DATABASE_URL"})
        self.assertEqual(self.env(p)["DATABASE_URL"]["valueFrom"]["secretKeyRef"]["name"], "booking-migrate-db")
        self.assertEqual(p["containers"][0]["command"], ["node", "dist/src/migrate.js"])

    def test_sqs_and_alb(self):
        docs = manifest(*SQS, *ALB, "--set", "worker.replicas=3")
        for component in ("publisher", "worker"):
            env = self.env(self.pod(docs, component))
            self.assertEqual(set(env), {"DATABASE_URL", "QUEUE_URL", "AWS_REGION"})
            self.assertEqual(env["QUEUE_URL"]["value"], SQS[3].split("=", 1)[1])
            self.assertEqual(env["AWS_REGION"]["value"], "eu-west-1")
        self.assertNotIn("QUEUE_URL", self.env(self.pod(docs, "api")))
        self.assertEqual(docs[("Deployment", "slotline-worker")]["spec"]["replicas"], 3)
        ingress = docs[("Ingress", "slotline-api")]
        annotations = ingress["metadata"]["annotations"]
        self.assertEqual(annotations["alb.ingress.kubernetes.io/scheme"], "internal")
        self.assertEqual(annotations["alb.ingress.kubernetes.io/ssl-redirect"], "443")
        self.assertEqual(json.loads(annotations["alb.ingress.kubernetes.io/listen-ports"]), [{"HTTP": 80}, {"HTTPS": 443}])
        self.assertEqual(annotations["alb.ingress.kubernetes.io/healthcheck-path"], "/health/ready")
        self.assertEqual(ingress["spec"]["ingressClassName"], "alb")
        self.assertEqual(ingress["spec"]["rules"][0]["http"]["paths"][0]["backend"]["service"]["name"], "slotline-api")

    def test_invalid_configuration_fails_closed(self):
        cases = [
            (["--set", "queue.transport=sqs"], "queue.url", "slotline"),
            (SQS[:-2], "queue.region", "slotline"),
            (SQS, "namespace slotline", "other"),
            (["--set", "queue.transport=invalid"], "queue.transport", "slotline"),
            (["--set-string", "queue.url=https://example.com"], "local mode", "slotline"),
            (["--set", "ingress.enabled=true"], "ingress.host", "slotline"),
            (ALB + ["--set", "ingress.scheme=wrong"], "ingress.scheme", "slotline"),
        ]
        for args, expected, namespace in cases:
            with self.subTest(args=args, namespace=namespace):
                result = render(*args, namespace=namespace)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected, result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
