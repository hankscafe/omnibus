"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ArrowLeft, Webhook, Terminal, Copy, Check, FileJson, Play, Loader2, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { useToast } from "@/components/ui/use-toast"
import { copyText } from "@/lib/utils/clipboard"
import { errorMessageOr } from '@/lib/utils/error';

export default function ApiGuidePage() {
  const [copied, setCopied] = useState(false);
  // The admin pastes the key to test. Nothing can read one back: keys made under Settings → Access &
  // Security are stored hashed, and the admin settings only ever return a stored secret as `********`
  // (the old tester sent that mask and got a 401 every time).
  const [apiKey, setApiKey] = useState<string>("");
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ status: number | null; body: string } | null>(null);

  const { toast } = useToast();

  useEffect(() => {
    document.title = "Omnibus - API Guide";
  }, []);

  const handleTestApi = async () => {
    const key = apiKey.trim();
    if (!key) return;
    setIsTesting(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/v1/stats', {
        method: 'GET',
        cache: 'no-store',
        headers: {
          'x-api-key': key
        }
      });
      const data = await res.json().catch(() => ({ error: "The endpoint did not return JSON." }));
      setTestResult({ status: res.status, body: JSON.stringify(data, null, 2) });
    } catch (e) {
      setTestResult({ status: null, body: JSON.stringify({ error: errorMessageOr(e, "Failed to reach endpoint.") }, null, 2) });
    } finally {
      setIsTesting(false);
    }
  };

  const yamlCode = `- Media:
    - Omnibus:
        icon: omnibus.png
        href: http://your-ip:3000
        description: Comic Book Manager
        widget:
            type: customapi
            url: http://your-ip:3000/api/v1/stats
            method: GET
            headers:
                x-api-key: "your_api_key_here"
            mappings:
              - field: { data: systemHealth }
                label: Status
                format: text
              - field: { data: totalSeries }
                label: Series
                format: number
              - field: { data: totalIssues }
                label: Issues
                format: number
              - field: { data: completed30d }
                label: Added (30d)
                format: number
              - field: { data: activeDownloads }
                label: Downloads
                format: number`;

  const handleCopyYaml = async () => {
    if (await copyText(yamlCode)) {
        setCopied(true);
        toast({ title: "Copied to Clipboard", description: "You can now paste this into your services.yaml" });
        setTimeout(() => setCopied(false), 2000);
    } else {
        toast({ title: "Copy failed", description: "Select the YAML and copy it manually.", variant: "destructive" });
    }
  };

  return (
    <div className="container mx-auto py-10 px-6 max-w-4xl space-y-8 transition-colors duration-300">
      
      <div className="flex items-center gap-4">
        <Link href="/admin/settings">
          <Button variant="ghost" size="icon" className="hover:bg-muted text-foreground">
            <ArrowLeft className="w-5 h-5" />
          </Button>
        </Link>
        <div>
            <h1 className="text-3xl font-bold flex items-center gap-3 text-foreground">
            <Webhook className="w-8 h-8 text-primary" /> Omnibus API Guide
            </h1>
            <p className="text-muted-foreground mt-1">Integrate Omnibus with third-party dashboards and tools.</p>
        </div>
      </div>

      <Card className="shadow-sm border-border bg-background">
        <CardHeader>
          <CardTitle className="text-xl">Authentication</CardTitle>
          <CardDescription>All API requests require an API key from Settings → Access &amp; Security. Keys under Profile → Manage API Keys are for reading apps (OPDS, Komga) and get 403 here.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
            <p className="text-sm text-foreground">Authentication can be handled in three ways. Pass your key using one of the following methods:</p>
            <div className="grid gap-3">
                <div className="flex items-center gap-3 bg-muted/50 p-3 rounded-lg border border-border">
                    <Badge variant="secondary" className="font-mono bg-primary/10 text-primary border-primary/30">Header</Badge>
                    <code className="text-sm font-mono font-bold text-foreground">x-api-key: YOUR_API_KEY</code>
                </div>
                <div className="flex items-center gap-3 bg-muted/50 p-3 rounded-lg border border-border">
                    <Badge variant="secondary" className="font-mono bg-primary/10 text-primary border-primary/30">Header</Badge>
                    <code className="text-sm font-mono font-bold text-foreground">Authorization: Bearer YOUR_API_KEY</code>
                </div>
                <div className="flex items-center gap-3 bg-muted/50 p-3 rounded-lg border border-border">
                    <Badge variant="secondary" className="font-mono bg-primary/10 text-primary border-primary/30">URL Param</Badge>
                    <code className="text-sm font-mono font-bold text-foreground">?apiKey=YOUR_API_KEY</code>
                </div>
            </div>
        </CardContent>
      </Card>

      <Card className="shadow-sm border-border bg-background">
        <CardHeader>
          <CardTitle className="text-xl flex items-center gap-2"><Terminal className="w-5 h-5 text-primary"/> Homepage Integration</CardTitle>
          <CardDescription className="text-muted-foreground">To display Omnibus stats on your <a href="https://gethomepage.dev" target="_blank" rel="noreferrer" className="text-primary hover:underline font-bold">Homepage</a> dashboard, use the following configuration in your <code className="bg-muted px-1 py-0.5 rounded text-foreground font-mono">services.yaml</code>.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
            <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/50 p-4 rounded-lg">
                <p className="text-sm text-amber-800 dark:text-amber-400 font-medium">
                    <strong>Note:</strong> Due to Homepage&apos;s strict YAML parsing logic for custom APIs, you must use the nested field mapping syntax <code className="bg-amber-100 dark:bg-amber-900/50 px-1 rounded font-mono">field: &#123; data: key &#125;</code> as shown in the example below.
                </p>
            </div>
            
            {/* Fully Theme-Aware Code Block */}
            <div className="relative group rounded-lg overflow-hidden border border-border bg-muted/30">
                <div className="flex items-center justify-between px-4 py-2 bg-muted/50 border-b border-border">
                    <span className="text-xs font-mono font-bold text-muted-foreground">services.yaml</span>
                    <Button variant="ghost" size="sm" className="h-7 text-xs font-bold text-muted-foreground hover:text-foreground hover:bg-muted" onClick={handleCopyYaml}>
                        {copied ? <Check className="w-3.5 h-3.5 mr-1.5 text-green-500" /> : <Copy className="w-3.5 h-3.5 mr-1.5" />}
                        {copied ? "Copied!" : "Copy Code"}
                    </Button>
                </div>
                <pre className="p-4 overflow-x-auto text-sm font-mono text-foreground leading-relaxed">
                    <code>{yamlCode}</code>
                </pre>
            </div>
        </CardContent>
      </Card>

      <Card className="shadow-sm border-border bg-background">
        <CardHeader>
          <CardTitle className="text-xl flex items-center gap-2"><FileJson className="w-5 h-5 text-primary"/> Endpoint: /api/v1/stats</CardTitle>
          <CardDescription>Returns real-time health and usage statistics for your Omnibus instance. Methods: <Badge variant="outline" className="text-[10px] font-mono border-primary/30 text-primary">GET</Badge>. The response is <code className="font-mono">{'{ "success": true, "data": { ... } }'}</code>, and the fields below sit under <code className="font-mono">data</code>. The contents of <code className="font-mono">queue</code> and <code className="font-mono">envPaths</code> may change between releases.</CardDescription>
        </CardHeader>
        <CardContent>
            <div className="overflow-x-auto rounded-lg border border-border mb-8">
                <table className="w-full text-sm text-left">
                    <thead className="bg-muted/50 border-b border-border text-muted-foreground font-medium uppercase text-xs tracking-wider">
                        <tr>
                            <th className="px-4 py-3">JSON Field</th>
                            <th className="px-4 py-3">Type</th>
                            <th className="px-4 py-3">Description</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">systemHealth</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">string</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">Status: <span className="font-semibold text-foreground">Healthy</span>, <span className="font-semibold text-foreground">Update Available</span>, or <span className="font-semibold text-foreground">Degraded (Download Client Issue)</span>.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">updateAvailable</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">boolean</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">Whether a newer version than <code className="font-mono">currentVersion</code> is on GitHub.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">currentVersion</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">string</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">The version of Omnibus currently running.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">latestVersion</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">string</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">The most recent version available on GitHub.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">totalSeries</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">number</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">Total number of series in the library.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">totalIssues</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">number</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">Number of issues in the library, including ones without a file yet (from the series&apos; metadata).</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">totalRequests</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">number</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">Lifetime count of user requests.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">totalUsers</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">number</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">Number of registered users.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">activeDownloads</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">number</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">Count of active tasks in the download client.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">queue</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">array</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">The active downloads, each with <code className="font-mono">id</code>, <code className="font-mono">name</code>, <code className="font-mono">progress</code>, <code className="font-mono">status</code>, <code className="font-mono">clientName</code> and <code className="font-mono">size</code>.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">completed30d</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">number</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">Monthly growth: issues added to the library in the last 30 days (scans and downloads).</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">failed30d</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">number</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">Downloads that failed or were given up (stalled) in the last 30 days.</td>
                        </tr>
                        <tr className="hover:bg-muted/30 transition-colors">
                            <td className="px-4 py-3 font-mono font-bold text-foreground">envPaths</td>
                            <td className="px-4 py-3"><Badge variant="secondary" className="font-mono text-[10px] bg-muted text-muted-foreground border-border">object</Badge></td>
                            <td className="px-4 py-3 text-muted-foreground">The database URL (password masked) and the backups, cache and logs folders.</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            {/* --- LIVE API TESTER --- */}
            <div className="pt-6 border-t border-border space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                        <h3 className="text-lg font-bold text-foreground">Live API Tester</h3>
                        <p className="text-xs text-muted-foreground mt-0.5">Ping your server locally to verify the response payload.</p>
                    </div>
                    <Button
                        onClick={handleTestApi}
                        disabled={isTesting || !apiKey.trim()}
                        className="font-bold bg-primary hover:bg-primary/90 text-primary-foreground shadow-sm w-full sm:w-auto"
                    >
                        {isTesting ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Play className="w-4 h-4 mr-2 fill-current" />}
                        Test Endpoint
                    </Button>
                </div>

                <div className="grid gap-2">
                    <Label htmlFor="api-test-key" className="text-foreground font-semibold">API key to test</Label>
                    <Input
                        id="api-test-key"
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        value={apiKey}
                        onChange={e => setApiKey(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') handleTestApi(); }}
                        placeholder="Paste an API key"
                        className="font-mono bg-background border-border"
                    />
                    <p className="text-xs text-muted-foreground flex items-start gap-1.5">
                        <Terminal className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                        A key is shown once, when you create it under Settings → Access &amp; Security. It is sent only to this server, as the <code className="font-mono">x-api-key</code> header, and is not saved.
                    </p>
                </div>

                {testResult && (
                    <div className="relative rounded-lg overflow-hidden border border-border bg-muted/30 animate-in fade-in slide-in-from-top-2 shadow-inner">
                        <div className="flex items-center justify-between px-4 py-2 bg-muted/50 border-b border-border">
                            <span className="text-xs font-mono font-bold text-muted-foreground">
                                JSON Response{testResult.status !== null && <span className={testResult.status >= 200 && testResult.status < 300 ? "ml-2 text-green-600 dark:text-green-400" : "ml-2 text-red-600 dark:text-red-400"}>HTTP {testResult.status}</span>}
                            </span>
                            <Button variant="ghost" size="icon" className="h-6 w-6 text-muted-foreground hover:text-foreground hover:bg-background" onClick={() => setTestResult(null)} aria-label="Close response">
                                <X className="w-4 h-4" />
                            </Button>
                        </div>
                        <pre className="p-4 overflow-x-auto text-xs sm:text-sm font-mono text-foreground leading-relaxed max-h-[400px]">
                            <code>{testResult.body}</code>
                        </pre>
                    </div>
                )}
            </div>
        </CardContent>
      </Card>
    </div>
  )
}