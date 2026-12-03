// java Check.java <url>: prints the HTTP status, or the TLS failure and its causes.
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public class Check {
  public static void main(String[] args) {
    try {
      var response = HttpClient.newHttpClient()
          .send(HttpRequest.newBuilder(URI.create(args[0])).build(), HttpResponse.BodyHandlers.discarding());
      System.out.println("HTTP " + response.statusCode());
    } catch (Exception e) {
      for (Throwable t = e; t != null; t = t.getCause()) {
        System.out.println(t.getClass().getSimpleName() + ": " + t.getMessage());
      }
      System.exit(1);
    }
  }
}
