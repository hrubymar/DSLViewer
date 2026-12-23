workspace "Big Bank plc" "Zkrácený příklad podle oficiálního Big Bank plc workspace." {

    !docs big-bank/docs
    !decisions big-bank/decisions

    model {
        customer = person "Personal Banking Customer" "A customer of the bank, with personal bank accounts." "Customer"

        group "Big Bank plc" {
            mainframe = softwareSystem "Mainframe Banking System" "Stores all of the core banking information about customers, accounts, transactions, etc." "Existing System"
            email = softwareSystem "E-mail System" "The internal Microsoft Exchange e-mail system." "Existing System"

            internetBankingSystem = softwareSystem "Internet Banking System" "Allows customers to view information about their bank accounts, and make payments." {
                singlePageApplication = container "Single-Page Application" "Provides all of the Internet banking functionality to customers via their web browser." "JavaScript" "Web Browser"
                mobileApp = container "Mobile App" "Provides a limited subset of the Internet banking functionality to customers via their mobile device." "Kotlin/Swift" "Mobile App"
                webApplication = container "Web Application" "Delivers the static content and the Internet banking single page application." "Java and Spring MVC"
                apiApplication = container "API Application" "Provides Internet banking functionality via a JSON/HTTPS API." "Java and Spring MVC" {
                    signinController = component "Sign In Controller" "Allows users to sign in to the Internet Banking System." "Spring MVC Rest Controller"
                    accountsSummaryController = component "Accounts Summary Controller" "Provides customers with a summary of their bank accounts." "Spring MVC Rest Controller"
                    securityComponent = component "Security Component" "Provides functionality related to signing in, changing passwords, etc." "Spring Bean"
                    mainframeFacade = component "Mainframe Banking System Facade" "A facade onto the mainframe banking system." "Spring Bean"
                }
                database = container "Database" "Stores user registration information, hashed authentication credentials, access logs, etc." "Oracle Database Schema" "Database"
            }
        }

        customer -> internetBankingSystem "Views account balances, and makes payments using"
        internetBankingSystem -> mainframe "Gets account information from, and makes payments using"
        internetBankingSystem -> email "Sends e-mail using"
        email -> customer "Sends e-mails to"

        customer -> webApplication "Visits bigbank.com/ib using" "HTTPS"
        customer -> singlePageApplication "Views account balances, and makes payments using"
        customer -> mobileApp "Views account balances, and makes payments using"
        webApplication -> singlePageApplication "Delivers to the customer's web browser"

        singlePageApplication -> signinController "Makes API calls to" "JSON/HTTPS"
        singlePageApplication -> accountsSummaryController "Makes API calls to" "JSON/HTTPS"
        mobileApp -> signinController "Makes API calls to" "JSON/HTTPS"
        signinController -> securityComponent "Uses"
        accountsSummaryController -> mainframeFacade "Uses"
        securityComponent -> database "Reads from and writes to" "JDBC"
        mainframeFacade -> mainframe "Makes API calls to" "XML/HTTPS"

        deploymentEnvironment "Live" {
            deploymentNode "Customer's mobile device" "" "Apple iOS or Android" {
                liveMobileAppInstance = containerInstance mobileApp
            }
            deploymentNode "Big Bank plc" "" "Big Bank plc data center" {
                deploymentNode "bigbank-web***" "" "Ubuntu" "" 4 {
                    deploymentNode "Apache Tomcat" "" "Apache Tomcat" {
                        liveWebApplicationInstance = containerInstance webApplication
                        liveApiApplicationInstance = containerInstance apiApplication
                    }
                }
                deploymentNode "bigbank-db01" "" "Ubuntu" {
                    deploymentNode "Oracle - Primary" "" "Oracle" {
                        liveDatabaseInstance = containerInstance database
                    }
                }
            }
        }
        liveMobileAppInstance -> liveApiApplicationInstance "Makes API calls to" "JSON/HTTPS"
        liveWebApplicationInstance -> liveApiApplicationInstance "Makes API calls to" "JSON/HTTPS"
        liveApiApplicationInstance -> liveDatabaseInstance "Reads from and writes to" "JDBC"
    }

    views {
        systemLandscape "SystemLandscape" {
            include *
            autoLayout lr
        }

        systemContext internetBankingSystem "SystemContext" {
            include *
            autoLayout lr
        }

        container internetBankingSystem "Containers" {
            include *
            autoLayout lr
        }

        component apiApplication "Components" {
            include *
            autoLayout lr
        }

        deployment internetBankingSystem "Live" "LiveDeployment" {
            include *
            autoLayout lr
        }

        dynamic * "SignIn" {
            customer -> webApplication "Visits bigbank.com/ib using" "HTTPS"
            customer -> singlePageApplication "Views account balances"
            singlePageApplication -> signinController "Makes API calls to" "JSON/HTTPS"
            signinController -> securityComponent "Uses"
            securityComponent -> database "Reads from and writes to" "JDBC"
            autoLayout lr
        }

        styles {
            element "Customer" {
                shape Person
                background #08427b
                color #ffffff
            }
            element "Existing System" {
                background #999999
                color #ffffff
            }
            element "Database" {
                shape Cylinder
            }
            element "Web Browser" {
                shape WebBrowser
            }
            element "Mobile App" {
                shape MobileDevicePortrait
            }
        }
    }
}
